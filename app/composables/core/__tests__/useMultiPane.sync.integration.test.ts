import { useWorkspaceTabHost, createPaneActivationCoordinator } from '../useWorkspaceTabHost';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { effectScope, nextTick, watch, type EffectScope } from 'vue';
import { setActiveWorkspaceDb } from '~/db/client';
import { useMultiPane } from '../useMultiPane';
import { usePaneApps } from '../usePaneApps';
import { useWorkspaceTabMetadata } from '../useWorkspaceTabMetadata';
import type { WorkspaceTab } from '~/core/workspace-tabs/types';
import { useHooks } from '~/core/hooks/useHooks';
import { createGate, installWorkspaceFixture } from '../../__tests__/workspace.fixture';

const createWorkspace = installWorkspaceFixture();
let scope: EffectScope;
beforeEach(() => { scope = effectScope(); });
afterEach(() => {
    scope.stop();
    vi.useRealTimers();
});

// Advance the resampling clock while IndexedDB continues to deliver real
// transactions. Date remains independent for the wall-clock regression.
function useHistoryClock() {
    vi.useFakeTimers({ toFake: ['performance', 'setTimeout', 'clearTimeout'] });
}

function openWorkspace(label: string) {
    return createWorkspace(label, 'active').db;
}

async function openHistory(label: string, twoPanes = false) {
    const db = openWorkspace(label);
    const row = { id: 'reply', thread_id: 'thread', role: 'assistant', index: 0,
        created_at: 1, updated_at: 1, clock: 1, deleted: false, data: { content: 'Initial' } };
    await db.messages.put(row);
    const pane = scope.run(() => useMultiPane())!;
    await pane.setPaneThread(0, 'thread');
    if (twoPanes) {
        pane.addPane();
        await pane.setPaneThread(1, 'thread');
    }
    await vi.waitFor(() => expect(pane.panes.value[0]!.messages[0]?.content).toBe('Initial'));
    return { db, pane, row };
}

describe('open workspace views receiving synced rows', () => {
    it.each(['finish', 'switch tabs', 'switch workspaces'])('isolates the newest turns while a cold tab loads: %s', async action => {
        const db = openWorkspace('progressive');
        const rows = Array.from({ length: 100 }, (_, index) => ({
            id: 'm' + index, thread_id: 'long', index, deleted: index === 97, clock: 1,
            role: index % 2 ? 'assistant' : 'user', created_at: 1, updated_at: 1,
            data: { content: 'Row ' + index },
        }));
        await db.messages.bulkPut(rows);
        const multi = scope.run(() => useMultiPane())!;
        const pane = multi.panes.value[0]!;
        const host = useWorkspaceTabHost(multi);
        const coordinator = createPaneActivationCoordinator();
        const open = (threadId: string) => host.bindResourceToPane(pane.id, { kind: 'chat', threadId }, coordinator.begin(pane.id));
        const changed = vi.fn();
        useHooks().addAction('ui.pane.thread:action:changed', changed);
        const collection = db.messages.toCollection();
        const prototype = Object.getPrototypeOf(collection);
        const read = prototype.toArray;
        const gate = Promise.withResolvers<void>();
        const seen: number[] = [];
        vi.spyOn(prototype, 'toArray').mockImplementation(async function (this: unknown) {
            const values = await read.call(this);
            seen.push(values.length);
            if (values.length === rows.length) await gate.promise;
            return values;
        });
        let openingPending: Promise<boolean | undefined> | undefined;
        const opening = action === 'switch workspaces'
            ? expect(open('long')).rejects.toThrow('Thread selection was rejected')
            : open('long');
        try {
            await vi.waitFor(() => expect(pane.historyPreview?.threadId).toBe('long'));
            expect(seen[0]).toBeLessThanOrEqual(33);
            openingPending = pane.historyPreview!.openingPending;
            const preview = pane.historyPreview!.messages;
            expect(preview[0]?.role).toBe('user');
            expect(preview.map(row => row.id)).toEqual(rows.slice(-32).filter(row => !row.deleted).map(row => row.id));
            expect(pane.messages).toEqual([]);
            expect(changed).not.toHaveBeenCalled();
            if (action === 'switch tabs') await open('another');
            if (action === 'switch workspaces') {
                openWorkspace('progressive-other');
            }
            if (action !== 'finish') expect(pane.historyPreview).toBeUndefined();
        } finally {
            gate.resolve();
            await opening;
        }
        expect(pane.historyPreview).toBeUndefined();
        if (action === 'finish') {
            await expect(openingPending).resolves.toBe(false);
            expect(pane.messages.map(row => row.id)).toEqual(rows.filter(row => !row.deleted).map(row => row.id));
            expect(changed).toHaveBeenCalledWith(expect.objectContaining({ messageCount: 99 }));
            await db.messages.update('m0', { data: { content: 'Synced edit' } });
            await vi.waitFor(() => expect(pane.messages[0]?.content).toBe('Synced edit'));
        } else {
            expect(pane.threadId).not.toBe('long');
            expect(pane.messages).toEqual([]);
        }
    });

    it('keeps range boundaries, moves, edits and new tail rows live in sparse histories', async () => {
        const db = openWorkspace('split-history');
        const row = (id: string, index: number, order_key = '') => ({
            id, thread_id: 'long', index, order_key, deleted: false, clock: 1,
            role: 'user', created_at: 1, updated_at: 1, data: { content: id },
        });
        // A 6M upper index creates cuts at 2M and 4M. Force an empty
        // middle interval and a tie whose key order differs from ID order.
        const rows = [
            row('low', -1), { ...row('early', 1), pending: true }, row('edge', 1_999_999),
            row('z', 4_000_000, 'a'), row('a', 4_000_000, 'b'),
            ...Array.from({ length: 40 }, (_, i) => row('late-' + i, 6_000_000 - 39 + i)),
        ];
        await db.messages.bulkPut(rows);
        const multi = scope.run(() => useMultiPane())!;
        const pane = multi.panes.value[0]!;
        const host = useWorkspaceTabHost(multi);
        const coordinator = createPaneActivationCoordinator();
        let openingPending: Promise<boolean | undefined> | undefined;
        const stop = watch(() => pane.historyPreview, preview => {
            if (preview) openingPending = preview.openingPending;
        }, { flush: 'sync' });
        const reads = vi.spyOn(Object.getPrototypeOf(db.messages.toCollection()), 'toArray');
        await host.bindResourceToPane(pane.id, { kind: 'chat', threadId: 'long' }, coordinator.begin(pane.id));
        stop();
        await expect(openingPending).resolves.toBe(true);
        expect(reads.mock.calls.length).toBeGreaterThanOrEqual(4);
        expect(pane.messages.map(m => m.id)).toEqual(rows.map(m => m.id));
        await db.transaction('rw', db.messages, async () => {
            await db.messages.update('low', { data: { content: 'Edited' } });
            await db.messages.update('edge', { index: 2_000_000 });
            await db.messages.update('z', { deleted: true });
            await db.messages.put(row('new', 7_000_000));
        });
        await vi.waitFor(() => expect(pane.messages.at(-1)?.id).toBe('new'));
        expect(pane.messages[0]?.content).toBe('Edited');
        expect(pane.messages.map(m => m.id)).toEqual([...rows.filter(m => m.id !== 'z').map(m => m.id), 'new']);
        await db.messages.update('edge', { data: { content: 'Moved and edited' } });
        await vi.waitFor(() => expect(pane.messages[2]?.content).toBe('Moved and edited'), { timeout: 3500 });
    }, 6000);

    it('never previews an answer whose selection may live before the tail', async () => {
        const db = openWorkspace('revision-tail');
        const rows = Array.from({ length: 60 }, (_, index) => ({
            id: 'm' + index, thread_id: 'long', index, role: 'user', deleted: false, clock: 1,
            created_at: 1, updated_at: 1, data: { content: 'Row ' + index },
        }));
        await db.messages.bulkPut(rows);
        await db.messages.update('m0', { data: { answer_revision_group: 'g', answer_revision_id: 'm0',
            answer_revision_selection: { clock: 3, hlc: '1:0:test', version_id: 'm0' } } });
        await db.messages.update('m59', { data: { answer_revision_group: 'g', answer_revision_id: 'm59' } });
        const multi = scope.run(() => useMultiPane())!;
        const pane = multi.panes.value[0]!;
        const preview = vi.fn();
        scope.run(() => watch(() => pane.historyPreview, preview, { flush: 'sync' }));
        await useWorkspaceTabHost(multi).bindResourceToPane(pane.id, { kind: 'chat', threadId: 'long' },
            createPaneActivationCoordinator().begin(pane.id));
        expect(preview).not.toHaveBeenCalled();
        expect(pane.messages.at(-1)?.id).toBe('m58');
    });

    it.each(['new', 'existing'] as const)('does not publish a %s app pane after switching workspaces', async (target) => {
        openWorkspace('pane-app');
        let finish!: (record: { id: string }) => void;
        const handle = usePaneApps().registerPaneApp({ id: 'workspace-delayed', label: 'Delayed', component: {},
            createInitialRecord: () => new Promise(resolve => { finish = resolve; }) });
        const panes = scope.run(() => useMultiPane())!;
        const pending = target === 'new' ? panes.newPaneForApp('workspace-delayed') : panes.setPaneApp(0, 'workspace-delayed');
        setActiveWorkspaceDb(null);
        finish({ id: 'old-workspace-record' });
        await pending;
        expect(panes.panes.value).toHaveLength(1);
        expect(panes.panes.value[0]?.mode).toBe('chat');
        handle.dispose();
    });

    it('bounds burst history updates and resamples all writes for both panes', async () => {
        const { db, pane, row } = await openHistory('burst', true);
        useHistoryClock();
        const updates = vi.fn();
        scope.run(() => watch(() => pane.panes.value[0]!.messages, updates, { flush: 'sync' }));
        for (let n = 0; n < 10; n++) {
            await db.messages.update('reply', { data: { content: `Update ${n}` }, clock: n + 2 });
            if (n === 5) await db.messages.put({ ...row, id: 'added', index: 1, data: { content: 'Added' } });
            await vi.advanceTimersByTimeAsync(100);
        }
        console.log('burst history assignments:', updates.mock.calls.length);
        expect(updates.mock.calls.length).toBeLessThanOrEqual(2);
        await vi.advanceTimersByTimeAsync(2000);
        await vi.waitFor(() => expect(pane.panes.value.map(p => p.messages.map(m => m.content))).toEqual([
            ['Update 9', 'Added'], ['Update 9', 'Added'],
        ]), { timeout: 1500 });
    }, 8000);

    it('bounds history reads across sustained writes and eventually delivers the last write', async () => {
        const { db, pane } = await openHistory('sustained', true);
        useHistoryClock();
        await vi.advanceTimersByTimeAsync(100);
        const prototype = Object.getPrototypeOf(db.messages.toCollection());
        const reads = vi.spyOn(prototype, 'toArray');
        for (let n = 0; n < 25; n++) {
            await db.messages.update('reply', { data: { content: `Update ${n}` }, clock: n + 2 });
            await vi.advanceTimersByTimeAsync(200);
        }
        await vi.advanceTimersByTimeAsync(2000);
        await vi.waitFor(() => expect(pane.panes.value.map(p => p.messages[0]?.content)).toEqual(['Update 24', 'Update 24']), { timeout: 1500 });
        console.log('sustained history reads:', reads.mock.calls.length);
        expect(reads.mock.calls.length).toBeLessThanOrEqual(4);
    }, 12000);

    it('serializes a slow history scan and delivers the trailing write', async () => {
        const { db, pane } = await openHistory('serialized');
        useHistoryClock();
        await vi.advanceTimersByTimeAsync(150);
        const prototype = Object.getPrototypeOf(db.messages.toCollection());
        const original = prototype.toArray;
        let release!: () => void;
        const gate = new Promise<void>(resolve => { release = resolve; });
        let active = 0, maxActive = 0, count = 0, entered = false;
        vi.spyOn(prototype, 'toArray').mockImplementation(function (this: any, ...args: any[]) {
            const result = original.apply(this, args); count++; active++; maxActive = Math.max(active, maxActive);
            return result.then(async (rows: unknown) => { if (count === 1) { entered = true; await gate; } return rows; }).finally(() => { active--; });
        });
        try {
            await db.messages.update('reply', { data: { content: 'Slow' } });
            await vi.waitFor(() => expect(entered).toBe(true));
            await db.messages.update('reply', { data: { content: 'Latest' } });
            await vi.advanceTimersByTimeAsync(2300);
            expect(maxActive).toBe(1);
            release();
            await vi.waitFor(() => expect(pane.panes.value[0]!.messages[0]?.content).toBe('Latest'), { timeout: 3500 });
            expect(count).toBe(2);
            // A subsequent write must still invalidate the replacement query
            // after it waited for the superseded scan.
            await db.messages.update('reply', { data: { content: 'After slow scan' } });
            await vi.waitFor(() => expect(pane.panes.value[0]!.messages[0]?.content).toBe('After slow scan'), { timeout: 3500 });
        } finally { release(); }
    }, 8000);

    it('bounds overlapping slow reads and stops work after detaching the pane', async () => {
        const { db, pane } = await openHistory('slow');
        await new Promise(resolve => setTimeout(resolve, 100));
        const prototype = Object.getPrototypeOf(db.messages.toCollection());
        const original = prototype.toArray;
        const reads = vi.spyOn(prototype, 'toArray').mockImplementation(function (this: any, ...args: any[]) {
            const result = original.apply(this, args);
            return result.then((rows: unknown) => new Promise(resolve => setTimeout(() => resolve(rows), 700)));
        });
        for (let n = 0; n < 8; n++) {
            await db.messages.update('reply', { data: { content: `Update ${n}` }, clock: n + 2 });
            await new Promise(resolve => setTimeout(resolve, 150));
        }
        await vi.waitFor(() => expect(pane.panes.value[0]!.messages[0]?.content).toBe('Update 7'), { timeout: 5000 });
        console.log('slow history reads:', reads.mock.calls.length);
        expect(reads.mock.calls.length).toBeLessThanOrEqual(3);
        await pane.setPaneThread(0, 'other');
        const before = reads.mock.calls.length;
        await db.messages.update('reply', { data: { content: 'Detached' } });
        await new Promise(resolve => setTimeout(resolve, 2200));
        expect(reads.mock.calls.length - before).toBeLessThanOrEqual(1);
    }, 12000);

    it('delivers trailing writes after the wall clock moves backwards', async () => {
        const { db, pane } = await openHistory('clock');
        useHistoryClock();
        await vi.advanceTimersByTimeAsync(100);
        const content = () => pane.panes.value[0]!.messages[0]?.content;
        await db.messages.update('reply', { data: { content: 'First' } });
        await vi.waitFor(() => expect(content()).toBe('First'), { interval: 0 });
        const now = Date.now.bind(Date);
        vi.spyOn(Date, 'now').mockImplementation(() => now() - 3_600_000);
        await vi.advanceTimersByTimeAsync(100);
        await db.messages.update('reply', { data: { content: 'Final' } });
        await vi.advanceTimersByTimeAsync(1899);
        expect(content()).toBe('First');
        await vi.advanceTimersByTimeAsync(1);
        await vi.waitFor(() => expect(content()).toBe('Final'), { interval: 0 });
    }, 6000);

    // Keep the real monotonic clock here. Prompt delivery after a quiet period
    // depends on the interval already elapsed when the pane opened.
    it('delivers an isolated write promptly and cancels pending history on workspace change', async () => {
        const { db, pane, row } = await openHistory('quiet');
        await new Promise(resolve => setTimeout(resolve, 2100));
        await db.messages.update('reply', { data: { content: 'Quiet' } });
        await vi.waitFor(() => expect(pane.panes.value[0]!.messages[0]?.content).toBe('Quiet'), { timeout: 700 });
        await db.messages.update('reply', { data: { content: 'Burst' } });
        await vi.waitFor(() => expect(pane.panes.value[0]!.messages[0]?.content).toBe('Burst'));
        await db.messages.update('reply', { data: { content: 'Stale' } });
        const other = openWorkspace('quiet');
        await other.messages.put({ ...row, data: { content: 'Other' } });
        await vi.waitFor(() => expect(pane.panes.value[0]!.messages[0]?.content).toBe('Other'));
        await new Promise(resolve => setTimeout(resolve, 2200));
        expect(pane.panes.value[0]!.messages[0]?.content).toBe('Other');
    }, 8000);

    it('keeps unrelated histories idle while shared conversation views update and detach', async () => {
        const db = openWorkspace('pane-observers');
        const row = { created_at: 1, updated_at: 1, deleted: false, clock: 1, role: 'assistant', index: 0 };
        await db.messages.bulkPut([
            { ...row, id: 'idle-row', thread_id: 'idle-thread', data: { content: 'Keep reading' } },
            { ...row, id: 'active-row', thread_id: 'active-thread', data: { content: 'Initial reply' } },
        ]);
        const pane = scope.run(() => useMultiPane())!;
        await pane.setPaneThread(0, 'idle-thread');
        pane.addPane();
        await pane.setPaneThread(1, 'active-thread');
        pane.addPane();
        await pane.setPaneThread(2, 'active-thread');
        // Let the initial live-query deliveries settle before measuring updates.
        await new Promise(resolve => setTimeout(resolve, 80));
        const idleUpdates = vi.fn();
        scope.run(() => watch(() => pane.panes.value[0]!.messages, idleUpdates, { flush: 'sync' }));

        await db.messages.update('active-row', { data: { content: 'Updated reply' }, clock: 2 });
        await vi.waitFor(() => expect(pane.panes.value.slice(1).map(p => p.messages[0]?.content)).toEqual(['Updated reply', 'Updated reply']));
        expect(idleUpdates, 'a neighboring write must not replace the idle pane history').not.toHaveBeenCalled();

        await pane.closePane(1);
        await db.messages.update('active-row', { data: { content: 'Still observed' }, clock: 3 });
        await vi.waitFor(() => expect(pane.panes.value[1]!.messages[0]?.content).toBe('Still observed'), { timeout: 3500 });
        expect(idleUpdates).not.toHaveBeenCalled();

        await pane.setPaneThread(1, 'replacement-thread');
        await db.messages.put({ ...row, id: 'replacement-row', thread_id: 'replacement-thread', data: { content: 'Replacement history' } });
        await vi.waitFor(() => expect(pane.panes.value[1]!.messages[0]?.content).toBe('Replacement history'));
        await db.messages.update('active-row', { data: { content: 'Detached write' }, clock: 4 });
        await new Promise(resolve => setTimeout(resolve, 80));
        expect(pane.panes.value[1]!.messages[0]?.content).toBe('Replacement history');
        expect(idleUpdates).not.toHaveBeenCalled();
    });

    it('publishes the first visible message when initial workspace reads are invalidated', async () => {
        const oldDb = openWorkspace('initial-a');
        const row = { id: 'reply', thread_id: 'thread', role: 'assistant', index: 0, created_at: 1,
            updated_at: 1, deleted: false, clock: 1, data: { content: 'Old' } };
        await oldDb.messages.put(row);
        const pane = scope.run(() => useMultiPane())!;
        await pane.setPaneThread(0, 'thread');
        await vi.waitFor(() => expect(pane.panes.value[0]?.messages[0]?.content).toBe('Old'));

        const db = openWorkspace('initial-b');
        const seen: string[] = [];
        scope.run(() => watch(() => pane.panes.value[0]?.messages, messages => {
            for (const message of messages ?? []) seen.push(String(message.content));
        }, { flush: 'sync' }));
        // Hold the first two real snapshots until a committed mutation supersedes each.
        const prototype = Object.getPrototypeOf(db.messages.toCollection());
        const toArray = prototype.toArray;
        const pending: Array<() => void> = [];
        let scans = 0;
        vi.spyOn(prototype, 'toArray').mockImplementation(function (this: unknown) {
            return toArray.call(this).then(async (rows: unknown) => {
                if (++scans <= 2) await new Promise<void>(resolve => pending.push(resolve));
                return rows;
            });
        });
        try {
            await vi.waitFor(() => expect(pending).toHaveLength(1));
            await db.messages.put({ ...row, id: 'removed', deleted: true });
            pending[0]!();
            await vi.waitFor(() => expect(pending).toHaveLength(2));
            await db.messages.put({ ...row, data: { content: 'First' } });
            await oldDb.messages.update('reply', { data: { content: 'Stale' } });
            pending[1]!();
            await vi.waitFor(() => expect(pane.panes.value[0]?.messages[0]?.content).toBe('First'));
            expect(seen).not.toContain('Old');
            expect(seen).not.toContain('Stale');
        } finally {
            for (const release of pending) release();
        }
    });

    it('refreshes an open conversation from user/assistant writes, edits and deletes, then releases the old workspace and scope', async () => {
        const db = openWorkspace('chat-sync-a');
        const pane = scope.run(() => useMultiPane())!;
        await pane.setPaneThread(0, 'shared-thread');
        const row = { thread_id: 'shared-thread', created_at: 1, updated_at: 1, deleted: false, clock: 1 };
        await db.messages.put({ ...row, id: 'user-turn', role: 'user', data: { content: 'Hello from another browser' }, index: 0 });
        await vi.waitFor(() => expect(pane.panes.value[0]!.messages.map(message => message.content)).toEqual(['Hello from another browser']));
        await db.messages.put({ ...row, id: 'reply', role: 'assistant', data: { content: 'Completed reply' }, index: 1 });
        await vi.waitFor(() => expect(pane.panes.value[0]!.messages.map(message => message.content)).toEqual(['Hello from another browser', 'Completed reply']), { timeout: 3500 });
        await db.messages.update('reply', { data: { content: 'Edited reply' }, clock: 2 });
        await vi.waitFor(() => expect(pane.panes.value[0]!.messages[1]!.content).toBe('Edited reply'), { timeout: 3500 });
        await db.messages.update('user-turn', { deleted: true, clock: 3 });
        await vi.waitFor(() => expect(pane.panes.value[0]!.messages.map(message => message.id)).toEqual(['reply']), { timeout: 3500 });
        const otherDb = openWorkspace('chat-sync-b');
        await otherDb.messages.put({ ...row, id: 'private-reply', role: 'assistant', data: { content: 'Other workspace' }, index: 0 });
        await vi.waitFor(() => expect(pane.panes.value[0]!.messages.map(message => message.content)).toEqual(['Other workspace']));
        await db.messages.update('reply', { data: { content: 'Old workspace must not leak' } });
        await nextTick();
        expect(pane.panes.value[0]!.messages[0]!.content).toBe('Other workspace');
        scope.stop();
        await otherDb.messages.update('private-reply', { data: { content: 'Disposed view must not update' } });
        await new Promise(resolve => setTimeout(resolve, 80));
        expect(pane.panes.value[0]!.messages[0]!.content).toBe('Other workspace');
    }, 12000);

    it.each([false, true])('preserves history on initial observation failure (fallback fails: %s)', async (fallbackFails) => {
        const db = openWorkspace('observer-initial');
        const row = { role: 'assistant', index: 0, created_at: 1, updated_at: 1, clock: 1, deleted: false };
        await db.messages.bulkPut([
            { ...row, id: 'original', thread_id: 'original', data: { content: 'Original history' } },
            { ...row, id: 'requested', thread_id: 'requested', data: { content: 'Requested history' } },
        ]);
        const pane = scope.run(() => useMultiPane())!;
        await pane.setPaneThread(0, 'original');

        const collection = db.messages.toCollection();
        const prototype: typeof collection = Object.getPrototypeOf(collection);
        const reads = vi.spyOn(prototype, 'toArray').mockRejectedValueOnce(new Error('Observation failed'));
        if (fallbackFails) reads.mockRejectedValueOnce(new Error('Fallback read failed'));

        const selection = pane.setPaneThread(0, 'requested');
        if (fallbackFails) {
            await expect(selection).rejects.toThrow('Fallback read failed');
            expect(pane.panes.value[0]?.threadId).toBe('original');
            expect(pane.panes.value[0]?.messages[0]?.content).toBe('Original history');
        } else {
            await expect(selection).resolves.toBe(true);
            expect(pane.panes.value[0]?.messages[0]?.content).toBe('Requested history');
        }
    });

    it('recovers the open history after a transient observer read failure without rebinding the pane', async () => {
        const db = openWorkspace('observer-recovery');
        await db.messages.put({ id: 'reply', thread_id: 'thread', role: 'assistant', index: 1,
            created_at: 1, updated_at: 1, clock: 1, deleted: false, data: { content: 'Original' } });
        const pane = scope.run(() => useMultiPane())!;
        await pane.setPaneThread(0, 'thread');
        await new Promise(resolve => setTimeout(resolve, 80));
        const collection = db.messages.toCollection();
        const prototype: typeof collection = Object.getPrototypeOf(collection);
        const reads = vi.spyOn(prototype, 'toArray');
        reads.mockRejectedValueOnce(new Error('Synthetic transient read error'));
        await db.messages.update('reply', { data: { content: 'Recovered' }, clock: 2 });
        await vi.waitFor(() => expect(reads).toHaveBeenCalled());
        reads.mockRestore();
        await vi.waitFor(() => expect(pane.panes.value[0]!.messages[0]?.content).toBe('Recovered'), { timeout: 3000 });
        await db.messages.update('reply', { data: { content: 'Still live' }, clock: 3 });
        await vi.waitFor(() => expect(pane.panes.value[0]!.messages[0]?.content).toBe('Still live'));
    });

    it('preserves the outgoing document and reports rejection when thread selection is vetoed', async () => {
        openWorkspace('veto');
        const pane = scope.run(() => useMultiPane())!;
        pane.updatePane(0, { mode: 'doc', documentId: 'original-document', threadId: '', messages: [] });
        useHooks().addFilter('ui.pane.thread:filter:select', () => false as const);
        const host = useWorkspaceTabHost(pane);
        const paneId = pane.panes.value[0]!.id;
        await expect(host.bindResourceToPane(paneId, { kind: 'chat', threadId: 'blocked' },
            createPaneActivationCoordinator().begin(paneId))).rejects.toThrow(/selection/i);
        expect(pane.panes.value[0]).toMatchObject({ mode: 'doc', documentId: 'original-document', threadId: '', messages: [] });
        expect(pane.panes.value[0]!.pendingThreadId).toBeUndefined();
    });

    it.each(['pane reindexed', 'activation superseded'] as const)('releases its pending chat intent after %s', async change => {
        openWorkspace('pending-intent');
        const pane = scope.run(() => useMultiPane())!;
        pane.addPane();
        const target = pane.panes.value[1]!;
        const coordinator = createPaneActivationCoordinator();
        const { reached, wait, release } = createGate();
        useHooks().addFilter('ui.pane.thread:filter:select', async thread => { await wait(); return thread; });
        const host = useWorkspaceTabHost(pane);
        const binding = host.bindResourceToPane(target.id, { kind: 'chat', threadId: 'next-chat' }, coordinator.begin(target.id));
        try {
            await reached;
            if (change === 'pane reindexed') await pane.closePane(0);
            else coordinator.begin(target.id);
            release(); await binding;
            expect(target.pendingThreadId).toBeUndefined();
            expect(target.threadId).toBe(change === 'pane reindexed' ? 'next-chat' : '');
        } finally { release(); await binding; }
    });

    it('refreshes open tab titles after direct sync writes without document or thread CRUD hooks', async () => {
        const db = openWorkspace('metadata-sync');
        const metadata = scope.run(() => useWorkspaceTabMetadata())!;
        const tabs: WorkspaceTab[] = [{ id: 'doc-tab', resource: { kind: 'document', documentId: 'doc' }, cachedTitle: 'Old title', createdAt: 1, lastActivatedAt: 1, ephemeral: false }];
        await db.posts.put({ id: 'doc', postType: 'doc', title: 'Original', content: '{}', created_at: 1, updated_at: 1, deleted: false, clock: 1 });
        await metadata.refresh(tabs);
        await db.posts.update('doc', { title: 'Renamed remotely' });
        await vi.waitFor(() => expect(metadata.titleFor(tabs[0]!).title).toBe('Renamed remotely'));
    });
});
