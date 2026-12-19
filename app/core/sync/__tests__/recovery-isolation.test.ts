import 'fake-indexeddb/auto';
import Dexie from 'dexie';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { SubscriptionManager } from '../subscription-manager';
import { getSyncStateId } from '../cursor-manager';
import type { PendingOp, SnapshotRequest, SnapshotResponse, SyncProvider } from '~~/shared/sync/types';
import { FULL_HISTORY_PULL_RETENTION } from '~~/shared/sync/types';
import { evictWorkspaceDb, setActiveWorkspaceDb, type Or3DB, type SyncQuarantineRow } from '~/db/client';
import { getWriteTxTableNames } from '~/db/util';
import { getHookBridge } from '../hook-bridge';
import { ConflictResolver } from '../conflict-resolver';
import { applySnapshotChain } from '../snapshot-applier';
import { captureHistoryReview, exportQuarantined, listQuarantined, recoverHistoryPut } from '../sync-quarantine';
import { pauseHistoryProtocol, readHistory } from '../history-incarnation';

const session = vi.hoisted(() => ({
    authenticated: true, user: { id: 'a' }, workspace: { id: '' }, role: 'owner', authorizationRevision: 3,
}));
vi.mock('~/composables/auth/useSessionContext', () => ({ getCachedSessionContext: () => session }));
vi.mock('~/composables/auth/useLocalWorkspaceSession', () => ({ getLocalWorkspaceSession: () => session }));
vi.mock('~/core/hooks/useHooks', () => ({ useHooks: () => ({ doAction: async () => {} }) }));

let db: Or3DB;
const scope = { workspaceId: '', principalId: 'a' };
const row = (value: string) => ({ id: 'k', name: 'k', value, clock: 2, deleted: false, created_at: 1, updated_at: 1 });
const held: SyncQuarantineRow = {
    id: 'review', pk: 'k', tableName: 'kv', source: 'snapshot_apply', variant: 'history_reset',
    accountId: 'a', status: 'quarantined', quarantinedAt: 12, diagnostics: [], sourceIncarnation: 'old',
    op: { operation: 'put', payload: row('held') },
};
const page = { workspaceId: '', snapshotId: 's', highWatermark: 3, historyIncarnation: 'current', items: [], nextPageToken: null };
const provider = (during: () => unknown) => ({ id: 'gateway', async pull() {
    await during();
    return { ...FULL_HISTORY_PULL_RETENTION, changes: [], historyIncarnation: 'current', nextCursor: 0, hasMore: false };
} }) as unknown as SyncProvider;

beforeEach(async () => {
    session.user.id = 'a';
    session.authorizationRevision = 3;
    session.role = 'owner';
    scope.workspaceId = session.workspace.id = page.workspaceId = crypto.randomUUID();
    db = setActiveWorkspaceDb(scope.workspaceId);
    await db.open();
    db.syncHistoryAtOpen = 'current';
    await db.sync_state.put({ id: 'sync_history', historyIncarnation: 'current', phase: 'ready', resetTarget: null,
        firstBindEligible: false, cursor: 0, lastSyncAt: 1, deviceId: 'device' });
});
afterEach(async () => {
    vi.restoreAllMocks();
    evictWorkspaceDb(scope.workspaceId, { force: true });
    await Dexie.delete(db.name);
});

it.each(['user', 'permission', 'authorization', 'write', 'tombstone', 'evidence', 'pause', 'switch'] as const)(
    'keeps the saved copy when %s changes during the server check', async change => {
        await db.sync_quarantine.put(held);
        getHookBridge(db).start();
        const transport = provider(async () => {
            switch (change) {
                case 'user': session.user.id = 'b'; break;
                case 'permission': session.role = 'viewer'; break;
                case 'authorization': session.authorizationRevision++; break;
                case 'write':
                    await db.transaction('rw', getWriteTxTableNames(db, 'kv'), () => db.kv.put(row('new edit')));
                    break;
                case 'tombstone':
                    await db.tombstones.put({ id: 'kv:k', tableName: 'kv', pk: 'k', clock: 4, deletedAt: 4 });
                    break;
                case 'evidence': await db.sync_quarantine.update(held.id, { op: { payload: row('new evidence') } }); break;
                case 'pause': await pauseHistoryProtocol(db, 'gateway', scope, null, await readHistory(db)); break;
                case 'switch': setActiveWorkspaceDb(null); setActiveWorkspaceDb(scope.workspaceId); break;
            }
        });
        await expect(recoverHistoryPut(db, transport, scope, held.id, 'current')).rejects.toThrow();
        expect((await db.sync_quarantine.get(held.id))?.status).toBe('quarantined');
        expect((await db.kv.get('k'))?.value).toBe(change === 'write' ? 'new edit' : undefined);
        expect(await db.pending_ops.count()).toBe(change === 'write' ? 1 : 0);
    });

it('detects a changed record between the first and second confirmation', async () => {
    await db.sync_quarantine.put(held);
    const confirmation = await captureHistoryReview(db, scope, held, 'current');
    await db.kv.put(row('concurrent edit'));
    getHookBridge(db).start();
    await expect(recoverHistoryPut(db, provider(() => {}), scope, held.id, 'current', confirmation)).rejects.toThrow(/changed/);
    expect((await db.kv.get('k'))?.value).toBe('concurrent edit');
    expect(await db.pending_ops.count()).toBe(0);
});

it('refuses to resolve the evidence using a preexisting operation with an equal clock', async () => {
    await db.sync_quarantine.put(held);
    const existing: PendingOp = {
        id: 'older', accountId: 'a', tableName: 'kv', pk: 'k', operation: 'put', status: 'pending', attempts: 0,
        stamp: { clock: 1, hlc: '1:0:x', opId: crypto.randomUUID(), deviceId: 'x' }, payload: row('other'), createdAt: 1,
    };
    await db.pending_ops.put(existing);
    await expect(recoverHistoryPut(db, provider(() => {}), scope, held.id, 'current')).rejects.toThrow(/capture/);
    expect(await db.kv.count()).toBe(0);
    expect(await db.pending_ops.toArray()).toEqual([existing]);
    expect((await db.sync_quarantine.get(held.id))?.status).toBe('quarantined');
});

it('excludes private KV values and mixed-owner local intent at capture and on legacy exports', async () => {
    const secret = { ...row('DEVICE_ONLY'), id: 'other', name: 'openai_api_key' };
    const pending: PendingOp = {
        id: 'p', accountId: 'b', tableName: 'kv', pk: 'k', operation: 'put', status: 'pending', attempts: 0,
        stamp: { clock: 2, hlc: '2:0:x', opId: crypto.randomUUID(), deviceId: 'x' }, payload: row('UNSENT_B'), createdAt: 1,
    };
    await db.kv.bulkPut([secret, row('UNSENT_B')]);
    await db.pending_ops.put(pending);
    const resolver = new ConflictResolver(db, 'a');
    await resolver.applyChanges([], ['other', 'k'].map((pk, index) => ({
        tableName: 'kv', pk, serverVersion: index + 1, reason: 'invalid_payload', originalKind: 'put', evidenceRef: pk,
    })));
    expect(JSON.stringify(await db.sync_quarantine.toArray())).not.toMatch(/UNSENT_B|DEVICE_ONLY/);
    await db.sync_quarantine.bulkPut([
        { ...held, id: 'old', accountId: undefined, variant: 'incoming', localRow: secret },
        { ...held, id: 'mixed', variant: 'incoming', pendingIntent: [pending] },
        { ...held, id: 'nested', op: { payload: secret } },
        { ...held, id: 'account', scope: { ...scope, principalId: 'b' }, localRow: row('UNSENT_B') },
        { ...held, id: 'workspace', scope: { ...scope, workspaceId: 'other' }, localRow: row('UNSENT_B') },
    ]);
    expect(await exportQuarantined(db, 'a')).not.toMatch(/UNSENT_B|DEVICE_ONLY/);
    expect(await db.pending_ops.get('p')).toEqual(pending);
});

it('attributes private notification evidence only to its verified recipient', async () => {
    await new ConflictResolver(db, 'a').applyChanges([], [{ tableName: 'notifications', pk: 'n',
        originalKind: 'put', serverVersion: 1, reason: 'invalid_payload', evidenceRef: 'n' }]);
    expect(await listQuarantined(db, 'a')).toHaveLength(1);
    expect(await listQuarantined(db, 'b')).toHaveLength(0);
    expect(await listQuarantined(db)).toHaveLength(0);
});

it('retains the admitted local edit on an unavailable first binding', async () => {
    await db.sync_state.update('sync_history', { phase: 'unbound', historyIncarnation: null, firstBindEligible: true });
    db.syncHistoryAtOpen = null;
    getHookBridge(db).start();
    await db.transaction('rw', getWriteTxTableNames(db, 'kv'), () => db.kv.put(row('startup')));
    await applySnapshotChain(db, [{ ...page, unavailable: [{ tableName: 'kv', pk: 'k', originalKind: 'row',
        snapshotId: 's', highWatermark: 3, reason: 'invalid_payload', evidenceRef: 'e' }] }], scope, 'x', () => true, ['kv']);
    expect((await db.kv.get('k'))?.value).toBe('startup');
    expect(await db.pending_ops.count()).toBe(1);
});

it('keeps full workflow output only until superseded by a different revision', async () => {
    getHookBridge(db).start();
    const data = { type: 'workflow-execution', nodeOutputs: { answer: 'x'.repeat(270_000) } };
    const message = { id: 'message', thread_id: 'thread', index: 1, role: 'assistant' as const, pending: false,
        data, deleted: false, created_at: 1, updated_at: 1, clock: 1, order_key: '1:0:d' };
    await db.transaction('rw', getWriteTxTableNames(db, 'messages'), () => db.messages.put(message));
    const op = (await db.pending_ops.toArray())[0]!;
    expect(JSON.stringify(op.payload).length).toBeLessThan(256 * 1024);
    await applySnapshotChain(db, [page], scope, 'x', () => true, ['messages']);
    expect((await db.messages.get('message'))?.data).toEqual(data);
    await db.pending_ops.clear();
    const item = { kind: 'row' as const, tableName: 'messages', pk: 'message', payload: op.payload, revision: op.stamp };
    await applySnapshotChain(db, [{ ...page, items: [item] }], scope, 'x', () => true, ['messages']);
    expect((await db.messages.get('message'))?.data).toEqual(data);
    const revision = { ...op.stamp, clock: 3, opId: crypto.randomUUID() };
    const payload = { ...message, data: { type: 'workflow-execution', nodeOutputs: { answer: 'new' } },
        clock: 3, hlc: revision.hlc, op_id: revision.opId };
    await applySnapshotChain(db, [{ ...page, items: [{ ...item, revision, payload }] }], scope, 'x', () => true, ['messages']);
    expect((await db.messages.get('message'))?.data).toEqual(payload.data);
});

it('archives a foreign unsent row for its author when a different editor installs a replacement history', async () => {
    const stamp = { clock: 2, hlc: '2:0:b', opId: crypto.randomUUID(), deviceId: 'b' };
    const saved = { ...row('UNSENT_B'), hlc: stamp.hlc, op_id: stamp.opId };
    await db.kv.put(saved);
    await db.pending_ops.put({ id: 'mine', accountId: 'b', tableName: 'kv', pk: 'k', operation: 'put', status: 'pending',
        attempts: 0, createdAt: 1, stamp, payload: saved });
    await db.sync_state.update('sync_history', { phase: 'resetting', resetTarget: 'next' });
    await applySnapshotChain(db, [{ ...page, historyIncarnation: 'next' }], scope, 'x');
    expect(await exportQuarantined(db, 'a')).not.toContain('UNSENT_B');
    expect(await exportQuarantined(db, 'b')).toContain('UNSENT_B');
    expect(await db.sync_quarantine.count()).toBe(2);
});

it.each(['storage', 'proxy'] as const)('resumes the same snapshot after a %s interruption and commits both pages', async failure => {
    const tokens: Array<string | undefined> = [];
    const snapshot = async ({ pageToken }: SnapshotRequest): Promise<SnapshotResponse> => {
        tokens.push(pageToken);
        if (tokens.length === 2) {
            if (failure === 'proxy') throw Object.assign(new Error('upstream'), {
                status: 403, code: 'ERR_NETWORK', retryable: true,
            });
            vi.spyOn(db.snapshot_staging, 'bulkPut').mockRejectedValueOnce(
                new DOMException('Connection to Indexed Database server lost', 'UnknownError'));
        }
        const id = pageToken ? 'b' : 'a';
        return { ...page, nextPageToken: pageToken ? null : 'second', items: [{
            kind: 'row', tableName: 'kv', pk: id, payload: { ...row(id), name: id, id },
            revision: { clock: 2, hlc: '2:0:L', opId: crypto.randomUUID() },
        }] };
    };
    const transport: SyncProvider = {
        id: 'snapshot-retry', mode: 'gateway', snapshot,
        capabilities: { historyIncarnation: 'v1', snapshotBootstrap: 'snapshot-v1', subscriptionPages: 'v1' },
        pull: async request => ({ ...FULL_HISTORY_PULL_RETENTION, changes: [], historyIncarnation: 'current',
            nextCursor: request.cursor, hasMore: false }),
        subscribe: async () => () => {}, updateCursor: async () => {}, dispose: async () => {},
        push: async () => { throw new Error('Unexpected push during snapshot'); },
    };
    const manager = new SubscriptionManager(db, transport, scope, {
        snapshotAuthorization: 'owner', tables: ['kv'], reconnectDelays: [15],
    });
    try {
        await manager.start();
        await vi.waitFor(() => expect(manager.getStatus()).toBe('connected'), { timeout: 4000 });
        expect(tokens).toEqual(failure === 'proxy' ? [undefined, 'second', 'second'] : [undefined, 'second']);
        expect((await db.kv.toArray()).map(item => item.value)).toEqual(['a', 'b']);
        expect((await db.sync_state.get(getSyncStateId(scope)))?.cursor).toBe(3);
        expect(await db.snapshot_staging.count()).toBe(0);
    } finally { await manager.stop(); }
}, 10_000);
