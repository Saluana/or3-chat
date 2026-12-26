// @vitest-environment node
import 'fake-indexeddb/auto';
import type { H3Event } from 'h3';
import { afterEach, expect, it, vi } from 'vitest';
import { Or3DB } from '~/db/client';
import type { PendingOp, PushBatch, PushResult, SyncProvider } from '~~/shared/sync/types';
import { _resetForTest, destroySqliteDb, getRawDb, initializeSqliteDb } from '~~/node_modules/or3-provider-sqlite/dist/runtime/server/db/kysely.js';
import { runMigrations } from '~~/node_modules/or3-provider-sqlite/dist/runtime/server/db/migrate.js';
import { SqliteAuthWorkspaceStore } from '~~/node_modules/or3-provider-sqlite/dist/runtime/server/auth/sqlite-auth-workspace-store.js';
import { createSqliteWorkspaceAccessStore } from '~~/node_modules/or3-provider-sqlite/dist/runtime/server/admin/stores/sqlite-store.js';
import { SqliteSyncGatewayAdapter } from '~~/node_modules/or3-provider-sqlite/dist/runtime/server/sync/sqlite-sync-gateway-adapter.js';
import { emitWebhookSystemHook } from '~~/server/utils/webhooks/runtime';
import { OutboxManager } from '../outbox-manager';

vi.mock('~/core/hooks/useHooks', () => ({ useHooks: () => ({ doAction: async () => {} }) }));
vi.mock('~~/server/utils/webhooks/runtime', () => ({ emitWebhookSystemHook: vi.fn() }));

afterEach(async () => {
    vi.restoreAllMocks();
    await destroySqliteDb();
});

it.each([0, 12])('replays only unsettled SQLite writes after losing the client at ACK %i', async fault => {
    _resetForTest();
    await runMigrations(await initializeSqliteDb({ path: ':memory:', driver: 'better-sqlite3' }));
    const { userId } = await new SqliteAuthWorkspaceStore().getOrCreateUser({ provider: 'fixture', providerUserId: 'editor' });
    const { workspaceId } = await createSqliteWorkspaceAccessStore().createWorkspace({ name: 'Fixture', ownerUserId: userId });
    const scope = { workspaceId, principalId: userId };
    const event = { context: { __or3_session_context_fixture: { user: { id: userId }, workspace: { id: workspaceId } } } } as unknown as H3Event;
    const adapter = new SqliteSyncGatewayAdapter();
    const historyIncarnation = await adapter.getHistoryIncarnation(event, scope);
    const rows = Array.from({ length: 14 }, (_, i): PendingOp => {
        const id = 'message-' + i;
        const stamp = { opId: crypto.randomUUID(), clock: i + 1, deviceId: 'local', hlc: '1766000000000:00000:local' };
        return { id, accountId: userId, tableName: 'messages', pk: id, operation: 'put', stamp,
            createdAt: i + 1, attempts: 0, status: 'pending',
            payload: { id, thread_id: 'thread', role: 'user', index: i, order_key: i + ':0:local',
                data: { content: id }, deleted: false, created_at: 1, updated_at: 1, clock: stamp.clock } };
    });
    const receipts = () => getRawDb().prepare('SELECT op_id, server_version FROM change_log WHERE workspace_id = ? ORDER BY server_version').all(workspaceId);
    const replies: PushResult[] = [];
    vi.mocked(emitWebhookSystemHook).mockClear();
    let db = new Or3DB('outbox-replay-' + crypto.randomUUID());
    const push = vi.fn(async (batch: PushBatch) => {
        const reply = await adapter.push(event, batch);
        replies.push(reply);
        if (!fault && replies.length === 1) {
            db.close();
            throw new Error('Reply lost after SQLite commit');
        }
        return reply;
    });
    const provider: SyncProvider = {
        id: 'sqlite-replay', mode: 'gateway', capabilities: { historyIncarnation: 'v1' }, push,
        pull: vi.fn(), subscribe: vi.fn(), updateCursor: vi.fn(), dispose: vi.fn(),
    };
    try {
        await db.open();
        await db.sync_state.put({ id: 'sync_history', historyIncarnation, phase: 'ready',
            resetTarget: null, cursor: 0, lastSyncAt: 0, deviceId: 'local' });
        await db.pending_ops.bulkPut(rows);
        const crashOnDelete = () => {
            db.pending_ops.hook('deleting', (key, _row, tx) => {
                if (key === rows[fault - 1]?.id) {
                    // Abort the local ACK and prevent the old manager from cleaning up.
                    // The provider has already committed the entire push.
                    tx.abort();
                    db.close();
                }
            });
        };
        const restart = async () => {
            db = new Or3DB(db.name);
            await db.open();
            const manager = new OutboxManager(db, provider, scope);
            expect(await manager.flush()).toBe(false); // Live leases survive a restart.
            vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 120_000);
            return manager;
        };
        if (fault) crashOnDelete();
        await expect(new OutboxManager(db, provider, scope).flush()).rejects.toMatchObject({ name: 'DatabaseClosedError' });
        const committed = receipts();
        expect(committed).toHaveLength(rows.length);
        const restarted = await restart();
        expect(push).toHaveBeenCalledTimes(1);
        if (fault) {
            // The first six ACKs committed. Fail on the same row during replay.
            expect(await db.pending_ops.count()).toBe(8);
            crashOnDelete();
            await expect(restarted.flush()).rejects.toMatchObject({ name: 'DatabaseClosedError' });
            const secondRestart = await restart();
            expect(await db.pending_ops.count()).toBe(3);
            await secondRestart.flush();
        } else {
            await restarted.flush();
        }
        const offsets = fault ? [6, 11] : [0];
        expect(replies).toHaveLength(offsets.length + 1);
        for (const [index, offset] of offsets.entries()) {
            const replay = replies[index + 1]!;
            expect(replay.serverVersion).toBe(replies[0]!.serverVersion);
            expect(replay.results).toEqual(replies[0]!.results.slice(offset).map(({ opId, serverVersion }) =>
                expect.objectContaining({ opId, serverVersion, success: true, replayed: true, applied: true })));
        }
        expect(receipts()).toEqual(committed);
        expect(emitWebhookSystemHook).toHaveBeenCalledTimes(rows.length);
        expect(await db.pending_ops.count()).toBe(0);
    } finally { await db.delete(); }
});
