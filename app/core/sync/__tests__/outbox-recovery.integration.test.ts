import 'fake-indexeddb/auto';
import Dexie from 'dexie';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Or3DB } from '~/db/client';
import * as remote from '~/utils/remote-access';
import { getSyncCircuitBreaker } from '~~/shared/sync/circuit-breaker';
import { getWriteTxTableNames } from '~/db/util';
import * as generations from '~/core/storage/generation';
import { pauseHistoryProtocol, protocolPauseId, releaseHistoryProtocol } from '../history-incarnation';
import { isRecentOpId } from '../recent-op-cache';
import { OutboxManager } from '../outbox-manager';
import { getHookBridge, _resetHookBridge } from '../hook-bridge';
import { FULL_HISTORY_PULL_RETENTION, type PendingOp, type PushBatch, type PushResult, type SyncProvider } from '~~/shared/sync/types';
import { testUuid } from './sync-test-utils';
import { prepareSyncWrite } from '~~/shared/sync/prepare-sync-write';

vi.mock('~/core/hooks/useHooks', () => ({ useHooks: () => ({ doAction: vi.fn(async () => undefined) }) }));

function message(id: string, clock = 1, content = 'local content') {
    return { id, thread_id: 'thread-1', role: 'assistant' as const, index: 0,
        data: { content }, pending: false, error: null, file_hashes: null, deleted: false,
        created_at: 1, updated_at: clock, clock, hlc: `${clock}:0:local`, op_id: testUuid(`${id}-${clock}`) };
}
function op(id: string, clock = 1, content?: string): PendingOp {
    const payload = message(id, clock, content);
    return { id: `outbox-${id}-${clock}`, tableName: 'messages', operation: 'put', pk: id, payload,
        stamp: { clock, hlc: payload.hlc, deviceId: 'local', opId: payload.op_id },
        createdAt: clock, attempts: 0, status: 'pending' };
}
function accepted(ops: PendingOp[]): PushResult {
    return { results: ops.map((item) => ({ opId: item.stamp.opId, success: true, applied: true })), serverVersion: 1 };
}
function provider(push: SyncProvider['push']): SyncProvider {
    return {
        id: 'outbox-integration', mode: 'direct', push,
        pull: async () => ({ changes: [], nextCursor: 0, hasMore: false, ...FULL_HISTORY_PULL_RETENTION }),
        subscribe: async () => () => undefined,
        updateCursor: async () => undefined,
        dispose: async () => undefined,
    };
}
function deferred<T>() {
    let resolve!: (value: T) => void;
    let reject!: (error: unknown) => void;
    const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
    return { promise, resolve, reject };
}

describe('outbox durable recovery integration', () => {
    let db: Or3DB;
    const managers: OutboxManager[] = [];
    beforeEach(async () => {
        db = new Or3DB(`or3-outbox-recovery-${crypto.randomUUID()}`);
        await db.open();
        // Model the unmarked legacy DB used by this unfenced-provider suite.
        await db.sync_state.delete('sync_history');
        getHookBridge(db).start();
    });
    afterEach(async () => {
        for (const manager of managers.splice(0)) manager.stop();
        _resetHookBridge();
        vi.restoreAllMocks();
        db.close();
        await db.delete();
    });
    function manager(p: SyncProvider) {
        const result = new OutboxManager(db, p, { workspaceId: db.name }, { retryDelays: [0] });
        managers.push(result);
        return result;
    }
    async function remoteRows(write: () => Promise<unknown>) {
        await db.transaction('rw', db.messages, db.tombstones, (tx) => {
            getHookBridge(db).markSyncTransaction(tx);
            return write();
        });
    }

    it.each(['before', 'during'])('keeps a queued edit immediately due when the Mac pipe goes away %s push', async timing => {
        const edit = op('mac-reconnect');
        await db.pending_ops.put(edit);
        let paused = timing === 'before';
        vi.spyOn(remote, 'isRemoteWorkspacePaused').mockImplementation(() => paused);
        const push = vi.fn(async (batch: PushBatch) => {
            if (paused) throw new TypeError('The Mac is unavailable.');
            return accepted(batch.ops);
        });
        if (!paused) push.mockImplementationOnce(async () => {
            paused = true;
            throw new Error('The Mac connection was interrupted.');
        });
        const outbox = manager({ ...provider(push), mode: 'gateway' });
        for (let tick = 0; tick < 6; tick++) await outbox.flush();
        const retained = await db.pending_ops.get(edit.id);
        const breaker = getSyncCircuitBreaker(db.name + ':outbox-integration');
        expect(breaker.getState()).toBe('closed');
        // The first push durably normalizes the payload before touching the transport.
        expect(retained).toMatchObject({ attempts: 0, stamp: edit.stamp,
            payload: timing === 'before' ? edit.payload : push.mock.calls[0]![0].ops[0]!.payload });
        expect(retained?.payload).toMatchObject({ data: { content: 'local content' } });
        expect(push).toHaveBeenCalledTimes(timing === 'before' ? 0 : 1);
        paused = false;
        await outbox.flush();
        expect(await db.pending_ops.get(edit.id)).toBeUndefined();
        expect(push.mock.calls.at(-1)?.[0].ops[0]?.stamp.opId).toBe(edit.stamp.opId);
    });

    async function startIdleGateway(push: SyncProvider['push'], flushIntervalMs = 10_000) {
        const outbox = new OutboxManager(db, { ...provider(push), mode: 'gateway' },
            { workspaceId: db.name }, { flushIntervalMs });
        managers.push(outbox);
        const scanned = deferred<void>();
        const flush = outbox.flush.bind(outbox);
        const flushSpy = vi.spyOn(outbox, 'flush').mockImplementation(async (generation) => {
            const didWork = await flush(generation);
            if (!didWork) scanned.resolve();
            return didWork;
        });
        outbox.start();
        await scanned.promise;
        return { outbox, flushSpy };
    }

    it('delays provisional metadata and its references until upload verification without starving unrelated edits', async () => {
        vi.spyOn(generations, 'usesVersionedUploads').mockReturnValue(true);
        const push = vi.fn(async ({ ops }: PushBatch) => accepted(ops));
        const outbox = manager(provider(push));
        const hash = 'sha256:' + 'a'.repeat(64);
        const file = { hash, name: 'upload.png', kind: 'image' as const, mime_type: 'image/png', size_bytes: 5,
            deleted: false, clock: 1, created_at: 1, updated_at: 1, ref_count: 1 };
        await db.transaction('rw', getWriteTxTableNames(db, 'file_meta'), () => db.file_meta.put(file));
        await db.transaction('rw', getWriteTxTableNames(db, 'messages'), () => db.messages.bulkPut([
            { ...message('attachment'), file_hashes: JSON.stringify([hash]) }, message('unrelated')]));
        await outbox.flush();
        expect(push.mock.calls.flatMap(([batch]) => batch.ops.map(item => item.pk))).toEqual(['unrelated']);
        const deferred = await db.pending_ops.toArray();
        expect(deferred).toHaveLength(2);
        expect(deferred.every(item => item.status === 'retry_wait' && item.attempts === 0)).toBe(true);
        const storage_id = 'or3-generations-v1/namespace/workspace/version/digest';
        await db.transaction('rw', getWriteTxTableNames(db, 'file_meta'), () => db.file_meta.put({ ...file, clock: 2, storage_id }));
        await outbox.flush();
        await db.pending_ops.toCollection().modify({ nextAttemptAt: 0 });
        await outbox.flush();
        const sent = push.mock.calls.flatMap(([batch]) => batch.ops);
        expect(sent.filter(item => item.tableName === 'file_meta')).toEqual([
            expect.objectContaining({ payload: expect.objectContaining({ storage_id }) })]);
        expect(sent.some(item => item.pk === 'attachment')).toBe(true);
        expect(await db.pending_ops.count()).toBe(0);
    });

    it('retires deferred metadata when a hard-delete tombstone flushes before the upload', async () => {
        vi.spyOn(generations, 'usesVersionedUploads').mockReturnValue(true);
        const push = vi.fn(async ({ ops }: PushBatch) => accepted(ops));
        const outbox = manager(provider(push));
        const hash = 'sha256:' + 'a'.repeat(64);
        await db.transaction('rw', getWriteTxTableNames(db, 'file_meta'), () => db.file_meta.put({
            hash, name: 'cancel.png', kind: 'image', mime_type: 'image/png', size_bytes: 5,
            deleted: false, clock: 1, created_at: 1, updated_at: 1, ref_count: 1 }));
        await outbox.flush();
        await db.transaction('rw', getWriteTxTableNames(db, 'file_meta'), () => db.file_meta.delete(hash));
        await outbox.flush();
        await db.pending_ops.toCollection().modify({ nextAttemptAt: 0 });
        await outbox.flush();
        expect(push.mock.calls.flatMap(([batch]) => batch.ops.map(item => item.operation))).toEqual(['delete']);
        expect(await db.pending_ops.count()).toBe(0);
    });

    it('holds stale generation metadata for review instead of indefinitely retrying it', async () => {
        const push = vi.fn(async ({ ops }: PushBatch): Promise<PushResult> => ({
            serverVersion: 1, results: ops.map(item => ({ opId: item.stamp.opId, success: false,
                errorCode: 'CONFLICT', error: 'STORAGE_GENERATION_STALE' })),
        }));
        const outbox = manager(provider(push));
        const hash = 'sha256:' + 'b'.repeat(64);
        await db.transaction('rw', getWriteTxTableNames(db, 'file_meta'), () => db.file_meta.put({
            hash, name: 'stale.png', kind: 'image', mime_type: 'image/png', size_bytes: 5,
            storage_id: 'or3-generations-v1/namespace/ws/old/digest',
            deleted: false, clock: 1, created_at: 1, updated_at: 1, ref_count: 1 }));
        await outbox.flush();
        await outbox.flush();
        expect(push).toHaveBeenCalledOnce();
        expect(await db.pending_ops.count()).toBe(0);
        expect(await db.sync_quarantine.toArray()).toMatchObject([{ pk: hash, status: 'quarantined',
            localRow: { storage_id: 'or3-generations-v1/namespace/ws/old/digest' } }]);
    });

    it('wakes after a local transaction commits and coalesces its due rows in one push', async () => {
        const push = vi.fn(async ({ ops }: PushBatch) => accepted(ops));
        await startIdleGateway(push);
        await db.transaction('rw', getWriteTxTableNames(db, 'messages'), async () => {
            await db.messages.bulkPut([message('nudge-a'), message('nudge-b')]);
            expect(push).not.toHaveBeenCalled();
        });
        await vi.waitFor(async () => {
            expect(push).toHaveBeenCalledTimes(1);
            expect(await db.pending_ops.count()).toBe(0);
        }, { interval: 10, timeout: 1000 });
        expect(push.mock.calls[0]?.[0].ops.map(item => item.pk).sort()).toEqual(['nudge-a', 'nudge-b']);
    });

    it('does not wake for rolled back, not-yet-due, or stopped work', async () => {
        const push = vi.fn(async ({ ops }: PushBatch) => accepted(ops));
        const { outbox, flushSpy } = await startIdleGateway(push);
        await expect(db.transaction('rw', getWriteTxTableNames(db, 'messages'), async () => {
            await db.messages.put(message('rolled-back-wake'));
            throw new Error('rollback');
        })).rejects.toThrow('rollback');
        await db.pending_ops.put({ ...op('due-later'), nextAttemptAt: Date.now() + 60_000 });
        await new Promise(resolve => setTimeout(resolve, 120));
        expect(flushSpy).toHaveBeenCalledTimes(1);
        expect(await db.messages.get('rolled-back-wake')).toBeUndefined();
        await db.transaction('rw', getWriteTxTableNames(db, 'messages'), () => db.messages.put(message('stop-wake')));
        outbox.stop();
        await new Promise(resolve => setTimeout(resolve, 120));
        expect(flushSpy).toHaveBeenCalledTimes(1);
        expect(push).not.toHaveBeenCalled();
        expect(await db.pending_ops.count()).toBe(2);
    });

    // Failure inventory: every small write waking its own push exhausts the
    // server rate limit; new edits bypassing the auth backoff; a paced wake
    // delaying the first edit after idle; a paced edit never being sent.
    it.each([
        ['accepted', async ({ ops }: PushBatch) => accepted(ops)],
        ['forbidden', async () => { throw Object.assign(new Error('Forbidden'), { status: 403 }); }],
    ] as const)('wakes once, then paces steady writes to the heartbeat while pushes are %s', async (outcome, respond) => {
        const pushedAt: number[] = [];
        const push = vi.fn(async (batch: PushBatch) => { pushedAt.push(performance.now()); return respond(batch); });
        await startIdleGateway(push, 1000);
        const started = performance.now();
        let written = 0;
        while (performance.now() - started < 2500) {
            await db.transaction('rw', getWriteTxTableNames(db, 'messages'), () => db.messages.put(message(`steady-${written++}`)));
            await new Promise(resolve => setTimeout(resolve, 250));
        }
        expect(pushedAt[0]! - started).toBeLessThan(300);
        // One immediate wake, then one per heartbeat. An accepted push may also
        // find more work in its existing 100 ms follow-up scan.
        expect(pushedAt.length).toBeGreaterThanOrEqual(2);
        expect(pushedAt.length).toBeLessThanOrEqual(outcome === 'accepted' ? 6 : 3);
        if (outcome === 'accepted') await vi.waitFor(async () => {
            expect(await db.pending_ops.count()).toBe(0);
            expect(new Set(push.mock.calls.flatMap(([batch]) => batch.ops.map(item => item.pk))).size).toBe(written);
        }, { interval: 20, timeout: 2000 });
    });

    it('automatically drains transient failures after the short retry schedule is exhausted', async () => {
        await db.pending_ops.put(op('outage'));
        let online = false;
        const push = vi.fn(async ({ ops }: PushBatch) => { if (!online) throw new Error('network unavailable'); return accepted(ops); });
        const outbox = manager(provider(push));
        await outbox.flush();
        online = true;
        const now = Date.now();
        vi.spyOn(Date, 'now').mockReturnValue(now + 120_000);
        await outbox.flush();
        expect(push).toHaveBeenCalledTimes(2);
        expect(await db.pending_ops.count()).toBe(0);
    });

    it('captures a compact workflow tombstone and reuses its original wire bytes after a lost reply', async () => {
        const task = { ...message('workflow'), data: { type: 'workflow-execution', nodeOutputs: { answer: 'x'.repeat(280_000) } } };
        const payloads: string[] = [];
        const push = vi.fn(async ({ ops }: PushBatch) => {
            const item = ops[0]!;
            prepareSyncWrite(item);
            payloads.push(JSON.stringify([item.stamp, item.payload]));
            if (payloads.length === 2) throw new TypeError('lost response');
            return accepted(ops);
        });
        const outbox = manager(provider(push));
        await db.transaction('rw', getWriteTxTableNames(db, 'messages'), () => db.messages.put(task));
        await outbox.flush();
        await db.transaction('rw', getWriteTxTableNames(db, 'messages'), () =>
            db.messages.put({ ...task, deleted: true, updated_at: 2, clock: 2 }));
        const [captured] = await db.pending_ops.toArray();
        expect(captured).toMatchObject({ operation: 'delete', payload: { id: 'workflow', thread_id: 'thread-1', clock: 2, deleted: true } });
        expect(JSON.stringify(captured!.payload).length).toBeLessThan(1024);
        await outbox.flush();
        await db.pending_ops.toCollection().modify({ nextAttemptAt: 0 });
        await outbox.flush();
        expect(payloads).toHaveLength(3);
        expect(payloads[2]).toBe(payloads[1]);
        expect((await db.messages.get('workflow'))?.data).toEqual(task.data);
        expect(await db.pending_ops.count()).toBe(0);
    });

    it('does not re-compact an attempted legacy delete under its previous operation ID', async () => {
        const original = { ...op('held-message'), operation: 'delete' as const, attempts: 1, status: 'retry_wait' as const,
            payload: { id: 'held-message', data: { output: 'x'.repeat(280_000) }, deleted: true } };
        await db.pending_ops.put(original);
        const push = vi.fn(async ({ ops }: PushBatch) => accepted(ops));
        await manager(provider(push)).flush();
        expect(push.mock.calls[0]![0].ops[0]).toMatchObject({ stamp: original.stamp, payload: original.payload });
    });

    it('pushes a valid sibling while preserving a locally oversized operation for export', async () => {
        const huge = op('huge', 1, 'x'.repeat(300_000));
        await db.pending_ops.bulkPut([huge, op('healthy', 2)]);
        const push = vi.fn(async ({ ops }: PushBatch) => accepted(ops));
        const outbox = manager(provider(push));
        await outbox.flush();
        expect(push.mock.calls.flatMap(([request]) => request.ops.map((item) => item.pk))).toEqual(['healthy']);
        expect(await db.pending_ops.get('outbox-healthy-2')).toBeUndefined();
        expect(await db.pending_ops.get(huge.id)).toMatchObject({
            status: 'failed_permanent',
            failureKind: 'permanent',
            payload: huge.payload,
            lastError: 'This change exceeds sync limits. Reduce its size before trying again.',
            lastErrorDetails: { code: 'ERR_SYNC_PAYLOAD_TOO_LARGE', retryable: false },
        });
        await outbox.quarantineCorruptOps();
        const exported = JSON.parse(await outbox.exportQuarantined());
        expect(exported.entries.some((entry: { op: PendingOp }) => entry.op.id === huge.id &&
            (entry.op.payload as ReturnType<typeof message>).data.content.length === 300_000)).toBe(true);
    });

    it('commits large local messages with durable exportable failed sync intent', async () => {
        const content = 'z'.repeat(300_000);
        await db.transaction('rw', getWriteTxTableNames(db, 'messages'), () => db.messages.put(message('large-local', 1, content)));
        expect((await db.messages.get('large-local'))?.data).toMatchObject({ content });
        const outbox = manager(provider(async ({ ops }) => accepted(ops)));
        await outbox.quarantineCorruptOps();
        const exported = JSON.parse(await outbox.exportQuarantined());
        expect(exported.entries.some((entry: { localRow?: ReturnType<typeof message>; op: PendingOp }) =>
            entry.localRow?.data.content === content || (entry.op.payload as ReturnType<typeof message>)?.data.content === content)).toBe(true);
    });

    it('quarantines a malformed revision before coalescing and drains unrelated valid work', async () => {
        const bad = { ...op('corrupt'), stamp: undefined } as unknown as PendingOp;
        await db.pending_ops.bulkPut([bad, op('corrupt', 2), op('healthy', 3)]);
        const pushed: string[] = [];
        const outbox = manager(provider(async ({ ops }) => { pushed.push(...ops.map((item) => item.pk)); return accepted(ops); }));
        await outbox.flush();
        expect(pushed.sort()).toEqual(['corrupt', 'healthy']);
        expect((await outbox.getQuarantined()).some((entry) => entry.id === bad.id)).toBe(true);
    });

    it('keeps a newer tombstone when a stale push winner races a materialized soft delete', async () => {
        await remoteRows(async () => {
            await db.messages.put({ ...message('deleted', 2), deleted: true });
            await db.tombstones.put({ id: 'messages:deleted', tableName: 'messages', pk: 'deleted', deletedAt: 5, clock: 5, hlc: '5:0:remote', opId: testUuid('delete-five') });
        });
        const queued = op('deleted', 1);
        await db.pending_ops.put(queued);
        const winner = message('deleted', 3, 'stale server');
        await manager(provider(async () => ({ results: [{ opId: queued.stamp.opId, success: true, applied: false,
            winner: { kind: 'put', payload: winner, revision: { clock: 3, hlc: winner.hlc, opId: winner.op_id } } }], serverVersion: 1 }))).flush();
        expect((await db.messages.get('deleted'))?.deleted).toBe(true);
        expect((await db.tombstones.get('messages:deleted'))?.clock).toBe(5);
    });

    it('does not overwrite a newer tombstone arriving between a delete ACK read and write', async () => {
        const queued = { ...op('ack-delete', 2), operation: 'delete' as const, payload: { id: 'ack-delete', deleted: true, deleted_at: 2 } };
        const id = 'messages:ack-delete';
        await db.pending_ops.put(queued);
        await db.tombstones.put({ id, tableName: 'messages', pk: queued.pk, deletedAt: 1, clock: 1 });
        const other = new Or3DB(db.name);
        await other.open();
        const get = db.tombstones.get.bind(db.tombstones);
        let injected = false;
        let concurrentWrite: Promise<unknown> | undefined;
        vi.spyOn(db.tombstones, 'get').mockImplementation((...args) => get(...args).then(async (value) => {
            if (!injected) {
                injected = true;
                concurrentWrite = other.tombstones.put({ id, tableName: 'messages', pk: queued.pk, deletedAt: 9, clock: 9, hlc: '9:0:other', opId: testUuid('new-delete') });
                if (!Dexie.currentTransaction) await concurrentWrite;
            }
            return value;
        }));
        try {
            await manager(provider(async ({ ops }) => accepted(ops))).flush();
            await concurrentWrite;
            expect((await get(id))?.clock).toBe(9);
        } finally { other.close(); }
    });

    it('commits frozen puts before push and skips only the claim replaced by another tab', async () => {
        await db.sync_state.put({ id: 'sync_history', historyIncarnation: 'I', phase: 'ready',
            resetTarget: null, cursor: 0, lastSyncAt: 0, deviceId: '' });
        const rows = Array.from({ length: 28 }, (_, i) => op('batch-' + i, i + 1));
        await db.pending_ops.bulkPut(rows);
        const other = new Or3DB(db.name);
        await other.open();
        try {
            const writes = vi.spyOn(db, 'transaction');
            const writeCount = () => writes.mock.calls.filter(([mode]) => mode === 'rw').length;
            let before = 0;
            let after = 0;
            let frozen: PendingOp[] = [];
            const outbox = manager({ ...provider(async ({ ops }) => {
                before = writeCount();
                frozen = await other.pending_ops.toArray();
                await other.pending_ops.update(rows[15]!.id, { claimId: 'replacement' });
                after = writeCount();
                return { ...accepted(ops), historyIncarnation: 'I' };
            }), capabilities: { historyIncarnation: 'v1' } });
            await outbox.flush();
            expect(before).toBeGreaterThan(0);
            expect(before).toBeLessThan(rows.length);
            expect(writeCount() - after).toBe(5);
            expect(frozen).toHaveLength(rows.length);
            expect(frozen.every(row => row.wireNormalized && row.status === 'in_flight')).toBe(true);
            expect(await db.pending_ops.toArray()).toEqual([
                expect.objectContaining({ id: rows[15]!.id, claimId: 'replacement' }),
            ]);
        } finally { other.close(); }
    });

    it.each([
        ['pause', 28], ['history', 28], // Another freeze group would follow.
        ['pause', 4], ['history', 4],   // The current group is the last one.
        ['pause', 1], ['history', 1],   // Per-item freeze path.
        ['legacy pause', 4],
    ] as const)('defers the full push when %s changes during freeze of %i puts', async (boundary, count) => {
        await db.sync_state.put({ id: 'sync_history', historyIncarnation: 'I', phase: 'ready',
            resetTarget: null, cursor: 0, lastSyncAt: 0, deviceId: '' });
        const rows = Array.from({ length: count }, (_, i) => op('freeze-race-' + i, i + 1));
        await db.pending_ops.bulkPut(rows);
        const other = new Or3DB(db.name);
        await other.open();
        try {
            const scope = { workspaceId: db.name };
            const push = vi.fn(async ({ ops }: PushBatch) => ({ ...accepted(ops), historyIncarnation: 'I' }));
            const p = provider(push);
            let competing: Promise<unknown> | undefined;
            db.pending_ops.hook('updating', changes => {
                if (!('wireNormalized' in changes && changes.wireNormalized)) return;
                competing ??= Dexie.ignoreTransaction(() => boundary === 'history'
                    ? other.sync_state.update('sync_history', { historyIncarnation: 'J' })
                    : pauseHistoryProtocol(other, p.id, scope, null));
            });
            const outbox = manager(boundary === 'legacy pause' ? p : { ...p, capabilities: { historyIncarnation: 'v1' } });
            expect(await outbox.flush()).toBe(false);
            await competing;
            expect(push).not.toHaveBeenCalled();
            expect(rows.some(row => isRecentOpId(row.stamp.opId,
                { dbName: db.name, historyIncarnation: 'I' }))).toBe(false);
            const retained = await db.pending_ops.toArray();
            expect(retained).toHaveLength(count);
            expect(retained.every(row => row.attempts === 0)).toBe(true);
            if (boundary === 'history') {
                // The old owner cannot update leases in the replacement history.
                expect(retained.every(row => row.status === 'in_flight')).toBe(true);
            } else {
                const id = protocolPauseId(p.id, scope);
                await releaseHistoryProtocol(other, id, (await other.sync_state.get(id))?.pauseId);
                await outbox.flush();
                expect(push).toHaveBeenCalledTimes(1);
                expect(push.mock.calls[0]![0].ops.map(row => row.stamp.opId).sort())
                    .toEqual(rows.map(row => row.stamp.opId).sort());
                expect(await db.pending_ops.count()).toBe(0);
            }
        } finally { other.close(); }
    });

    it.each(['pause', 'history'])('honors a competing %s write before the next ACK group', async boundary => {
        await db.sync_state.put({ id: 'sync_history', historyIncarnation: 'I', phase: 'ready',
            resetTarget: null, cursor: 0, lastSyncAt: 0, deviceId: '' });
        await db.pending_ops.bulkPut(Array.from({ length: 28 }, (_, i) => op('race-' + i, i + 1)));
        const other = new Or3DB(db.name);
        await other.open();
        try {
            const p = provider(async ({ ops }) => ({ ...accepted(ops), historyIncarnation: 'I' }));
            let competing: Promise<unknown> | undefined;
            db.pending_ops.hook('deleting', () => {
                // Queue another connection while the first group owns sync_state.
                competing ??= Dexie.ignoreTransaction(() => boundary === 'pause'
                    ? pauseHistoryProtocol(other, p.id, { workspaceId: db.name }, null)
                    : other.sync_state.update('sync_history', { historyIncarnation: 'J' }));
            });
            await manager({ ...p, capabilities: { historyIncarnation: 'v1' } }).flush();
            await competing;
            const retained = await db.pending_ops.toArray();
            expect(retained).toHaveLength(22);
            expect(retained.every(row => row.status === 'in_flight' && row.wireNormalized && !row.attempts)).toBe(true);
        } finally { other.close(); }
    });

    it('checks lease expiry again for each row within one ACK group', async () => {
        await db.pending_ops.bulkPut([op('first', 1), op('second', 2), op('third', 3)]);
        const clock = vi.spyOn(Date, 'now');
        db.pending_ops.hook('deleting', () => { clock.mockReturnValue(Date.now() + 120_000); });
        await manager(provider(async ({ ops }) => accepted(ops))).flush();
        expect((await db.pending_ops.toArray()).map(row => row.pk).sort()).toEqual(['second', 'third']);
    });

    it('rolls back only the failed freeze group and recovers the full batch before sending', async () => {
        await db.pending_ops.bulkPut(Array.from({ length: 28 }, (_, i) => op('freeze-' + i, i + 1)));
        const push = vi.fn(async ({ ops }: PushBatch) => accepted(ops));
        let frozen = 0;
        db.pending_ops.hook('updating', changes => {
            if ('wireNormalized' in changes && changes.wireNormalized && ++frozen === 12) throw new Error('freeze failed');
        });
        await expect(manager(provider(push)).flush()).rejects.toThrow('freeze failed');
        expect(push).not.toHaveBeenCalled();
        const abandoned = await db.pending_ops.toArray();
        expect(abandoned).toHaveLength(28);
        expect(abandoned.every(row => row.status === 'in_flight')).toBe(true);
        expect(abandoned.filter(row => row.wireNormalized)).toHaveLength(6);
        vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 120_000);
        await manager(provider(push)).flush();
        expect(push.mock.calls[0]?.[0].ops).toHaveLength(28);
        expect(await db.pending_ops.count()).toBe(0);
    });

    it('retains only uncommitted ACK groups for replay after a later delete fails', async () => {
        await db.pending_ops.bulkPut(Array.from({ length: 28 }, (_, i) => op('ack-' + i, i + 1)));
        const push = vi.fn(async ({ ops }: PushBatch) => accepted(ops));
        let deletes = 0;
        db.pending_ops.hook('deleting', () => {
            if (++deletes === 12) throw new Error('ACK failed');
        });
        await manager(provider(push)).flush();
        const sent = push.mock.calls[0]![0].ops;
        expect(sent).toHaveLength(28);
        const retained = await db.pending_ops.toArray();
        expect(retained.map(row => row.id).sort()).toEqual(sent.slice(6).map(row => row.id).sort());
        expect(retained.every(row => row.status === 'retry_wait' && !row.claimId && row.wireNormalized)).toBe(true);
        vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 120_000);
        await manager(provider(push)).flush();
        const replay = push.mock.calls[1]![0].ops;
        expect(replay.map(row => row.stamp.opId)).toEqual(sent.slice(6).map(row => row.stamp.opId));
        expect(replay.every(row => row.attempts === 1)).toBe(true);
        expect(await db.pending_ops.count()).toBe(0);
    });

    it('releases only unacknowledged near-limit puts when stopped during ACKs', async () => {
        const content = 'x'.repeat(248 * 1024);
        await db.pending_ops.bulkPut(Array.from({ length: 8 }, (_, i) => op('large-' + i, i + 1, content)));
        const push = vi.fn(async ({ ops }: PushBatch) => accepted(ops));
        const outbox = manager(provider(push));
        let deletes = 0;
        db.pending_ops.hook('deleting', () => {
            if (++deletes === 7) outbox.stop();
        });
        expect(await outbox.flush()).toBe(false);
        const sent = push.mock.calls[0]![0].ops;
        expect(sent).toHaveLength(8);
        expect(await db.pending_ops.toArray()).toEqual([
            expect.objectContaining({ id: sent[7]!.id, stamp: sent[7]!.stamp, payload: sent[7]!.payload,
                status: 'retry_wait', attempts: 0, wireNormalized: true }),
        ]);
        await manager(provider(push)).flush();
        expect(push.mock.calls[1]![0].ops).toEqual([
            expect.objectContaining({ stamp: sent[7]!.stamp, payload: sent[7]!.payload }),
        ]);
        expect(await db.pending_ops.count()).toBe(0);
    });

    it('stops during the second freeze group and releases every claim without pushing', async () => {
        await db.pending_ops.bulkPut(Array.from({ length: 28 }, (_, i) => op('stop-' + i, i + 1)));
        const push = vi.fn(async ({ ops }: PushBatch) => accepted(ops));
        const outbox = manager(provider(push));
        let frozen = 0;
        db.pending_ops.hook('updating', changes => {
            if ('wireNormalized' in changes && changes.wireNormalized && ++frozen === 7) outbox.stop();
        });
        expect(await outbox.flush()).toBe(false);
        expect(push).not.toHaveBeenCalled();
        const released = await db.pending_ops.toArray();
        expect(released).toHaveLength(28);
        expect(released.every(row => row.status === 'retry_wait' && !row.claimId && !row.claimExpiresAt)).toBe(true);
        expect(released.filter(row => row.wireNormalized)).toHaveLength(7);
        await manager(provider(push)).flush();
        expect(push.mock.calls[0]?.[0].ops).toHaveLength(28);
        expect(await db.pending_ops.count()).toBe(0);
    });

    it('replays a cancelled batch unchanged and retries only missing and failed results', async () => {
        await db.pending_ops.bulkPut(Array.from({ length: 16 }, (_, i) => op('cancel-' + i, i + 1)));
        const started = deferred<PendingOp[]>();
        const first = manager(provider(({ ops }) => {
            started.resolve(ops);
            return new Promise<PushResult>(() => {});
        }));
        const flushing = first.flush();
        const sent = await started.promise;
        first.stop();
        await flushing;
        const retry = vi.fn(async ({ ops }: PushBatch) => ({
            serverVersion: 1,
            results: [{ opId: ops[0]!.stamp.opId, success: true },
                { opId: ops[1]!.stamp.opId, success: false, error: 'transient' }],
        }));
        await manager(provider(retry)).flush();
        expect(retry.mock.calls[0]?.[0].ops).toEqual(sent.map(row => ({ ...row, status: 'retry_wait', nextAttemptAt: expect.any(Number) })));
        const retained = await db.pending_ops.toArray();
        expect(retained.map(row => row.id).sort()).toEqual(sent.slice(1).map(row => row.id).sort());
        expect(retained.every(row => row.attempts === 1 && row.status === 'retry_wait')).toBe(true);
    });

    it('does not let a second manager steal a live push', async () => {
        await db.pending_ops.put(op('shared'));
        const response = deferred<PushResult>();
        const started = deferred<void>();
        const push = vi.fn(({ ops }: PushBatch) => { started.resolve(undefined); return response.promise.then(() => accepted(ops)); });
        const p = provider(push);
        const first = manager(p).flush();
        await started.promise;
        const second = manager(p).flush();
        await new Promise((resolve) => setTimeout(resolve, 20));
        response.resolve({ results: [], serverVersion: 1 });
        await Promise.all([first, second]);
        expect(push).toHaveBeenCalledTimes(1);
        expect(await db.pending_ops.count()).toBe(0);
    });

    it('ignores a suspended owner failure after another manager recovers and acknowledges its expired claim', async () => {
        await db.pending_ops.bulkPut([op('suspended'), op('abandoned')]);
        const late = deferred<PushResult>();
        const started = deferred<void>();
        const first = manager(provider(() => { started.resolve(undefined); return late.promise; })).flush();
        await started.promise;
        const now = Date.now();
        vi.spyOn(Date, 'now').mockReturnValue(now + 120_000);
        await manager(provider(async ({ ops }) => accepted(ops))).flush();
        late.reject(new Error('late suspended network error'));
        await first;
        expect(await db.pending_ops.count()).toBe(0);
    });

    it('persists the same generated order key locally and in the finalized stream operation', async () => {
        await db.transaction('rw', getWriteTxTableNames(db, 'messages'), () => db.messages.put({ ...message('stream'), pending: true }));
        await db.transaction('rw', getWriteTxTableNames(db, 'messages'), () => db.messages.update('stream', { pending: false, clock: 2 }));
        const local = await db.messages.get('stream');
        const [queued] = await db.pending_ops.toArray();
        expect(local?.order_key).toBeTruthy();
        expect((queued?.payload as { order_key: string }).order_key).toBe(local?.order_key);
    });
});
