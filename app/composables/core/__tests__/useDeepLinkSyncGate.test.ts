import { effectScope } from 'vue';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { useDeepLinkSyncGate } from '../useDeepLinkSyncGate';
import { Or3DB } from '~/db/client';
import { ThreadSchema } from '~/db/schema';
import { getSyncStateId } from '~/core/sync/cursor-manager';

const workspace = { workspaceId: 'workspace', principalId: 'principal' };
const thread = { kind: 'chat' as const, id: 'linked-thread' };
const document = { kind: 'doc' as const, id: 'linked-document' };
const stateId = getSyncStateId(workspace);
const tailId = JSON.stringify(['snapshot-tail-v1', stateId]);

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
    for (const cleanup of cleanups.splice(0)) await cleanup();
});

async function lab() {
    const db = new Or3DB(`deep-link-sync-gate-${crypto.randomUUID()}`);
    const effect = effectScope();
    const gate = effect.run(useDeepLinkSyncGate)!;
    cleanups.push(async () => { effect.stop(); await db.delete(); });
    await db.open();
    const coverage = { id: stateId, cursor: 0, lastSyncAt: Date.now(), deviceId: 'lab' };
    const tail = { ...coverage, id: tailId, snapshotGeneration: 'generation1', downloadedRecords: 32 };
    return { db, gate, coverage, tail, effect };
}

describe('first sync deep-link gate', () => {
    it.each([thread, document])('waits for scope coverage before treating an absent $kind as missing', async target => {
        const { db, gate, coverage } = await lab();
        const result = gate.waitForCoverage(() => db, workspace, target);
        await vi.waitFor(() => expect(gate.progress.value).toEqual({
            target, phase: 'downloading', downloadedRecords: 0,
        }));
        // A different principal's cursor says nothing about this route.
        await db.sync_state.put({ ...coverage, id: getSyncStateId({ ...workspace, principalId: 'somebody-else' }) });
        expect(gate.progress.value?.target).toEqual(target);
        await db.sync_state.put(coverage);
        await expect(result).resolves.toBe('waited');
        expect(gate.progress.value).toBeNull();
    });

    it('keeps the requested document waiting after installation until durable tail clears', async () => {
        const { db, gate, coverage, tail } = await lab();
        const result = gate.waitForCoverage(() => db, workspace, document);
        await vi.waitFor(() => expect(gate.progress.value?.phase).toBe('downloading'));
        await db.transaction('rw', db.sync_state, async () => {
            await db.sync_state.put(coverage);
            await db.sync_state.put(tail);
        });
        await vi.waitFor(() => expect(gate.progress.value).toEqual({
            target: document, phase: 'catching-up', downloadedRecords: 32,
        }));
        await db.sync_state.delete(tailId);
        await expect(result).resolves.toBe('waited');
    });

    it('honors new intents and unmount without waiting for the stale link', async () => {
        const { db, gate, effect } = await lab();
        const first = gate.waitForCoverage(() => db, workspace, thread);
        await vi.waitFor(() => expect(gate.progress.value?.target).toEqual(thread));
        const second = gate.waitForCoverage(() => db, workspace, document);
        await expect(first).resolves.toBe('cancelled');
        await vi.waitFor(() => expect(gate.progress.value?.target).toEqual(document));
        effect.stop();
        await expect(second).resolves.toBe('cancelled');
        expect(gate.progress.value).toBeNull();
    });

    it('only waits offline when the verified workspace already has an incomplete download', async () => {
        const { db, gate, tail } = await lab();
        await expect(gate.waitForCoverage(() => db, workspace, thread, false)).resolves.toBe('ready');
        await db.sync_state.put(tail);
        const pending = gate.waitForCoverage(() => db, workspace, thread, false);
        await vi.waitFor(() => expect(gate.progress.value?.phase).toBe('catching-up'));
        await db.sync_state.delete(tailId);
        await expect(pending).resolves.toBe('waited');
    });

    it('opens locally authored chat content without waiting for its first cloud cursor', async () => {
        const { db, gate } = await lab();
        await db.threads.put(ThreadSchema.parse({
            id: thread.id, title: 'Local draft', created_at: 1, updated_at: 1, clock: 1,
        }));
        await expect(gate.waitForCoverage(() => db, workspace, thread)).resolves.toBe('ready');
        expect(gate.progress.value).toBeNull();
    });

    it('rechecks the current DB when an obsolete handle misses the tail update', async () => {
        const initial = await lab();
        const rebound = await lab();
        await initial.db.sync_state.put(initial.tail);
        await rebound.db.sync_state.put(rebound.coverage);
        let current = initial.db;
        const result = initial.gate.waitForCoverage(() => current, workspace, document);
        await vi.waitFor(() => expect(initial.gate.progress.value?.phase).toBe('catching-up'));
        current = rebound.db;
        await expect(result).resolves.toBe('waited');
        expect(initial.gate.progress.value).toBeNull();
    });

    it('does not read a replacement workspace after scope ownership changes', async () => {
        const { db, gate } = await lab();
        let valid = true;
        const get = vi.fn(() => db);
        const result = gate.waitForCoverage(get, workspace, document, true, () => valid);
        await vi.waitFor(() => expect(gate.progress.value?.phase).toBe('downloading'));
        valid = false;
        get.mockClear();
        await expect(result).resolves.toBe('cancelled');
        expect(get).not.toHaveBeenCalled();
    });

    it('does not delay a warm route when the authoritative scope has no in-flight bootstrap', async () => {
        const { db, gate, coverage } = await lab();
        await db.sync_state.put(coverage);
        await expect(gate.waitForCoverage(() => db, workspace, thread)).resolves.toBe('ready');
        expect(gate.progress.value).toBeNull();
    });
});
