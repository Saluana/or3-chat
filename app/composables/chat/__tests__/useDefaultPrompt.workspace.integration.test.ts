import Dexie, { type PromiseExtended } from 'dexie';
import type { Kv } from '~/db/schema';
import { describe, expect, it, vi } from 'vitest';
import { useHooks } from '~/core/hooks/useHooks';
import { createGate, installWorkspaceFixture } from '../../__tests__/workspace.fixture';
import { setActiveWorkspaceDb, type Or3DB } from '~/db/client';
import { getDefaultPromptId, useDefaultPrompt } from '../useDefaultPrompt';

vi.mock('#imports', async original => ({
    ...await original<typeof import('#imports')>(), useHooks: () => useHooks(),
}));

const createWorkspace = installWorkspaceFixture();

async function fixture(label: string) {
    const { id, db } = createWorkspace(`default-prompt-${label}`);
    await db.kv.put({ id: 'identical-default-row', name: 'default_system_prompt_id',
        value: `${label}-existing`, clock: 1, created_at: 1, updated_at: 1, deleted: false });
    return { id, db };
}

// Intercept only this workspace's first() reads. Keep the original where
// available for assertions that must bypass the suspended read.
type ReadDefault = () => PromiseExtended<Kv | undefined>;
function interceptRead(db: Or3DB, read: (first: ReadDefault) => ReturnType<ReadDefault>) {
    const where = db.kv.where.bind(db.kv);
    const spy = vi.spyOn(db.kv, 'where').mockImplementation(((index: string) => {
        const query = where(index);
        const equals = query.equals.bind(query);
        query.equals = value => {
            const collection = equals(value);
            const first = collection.first.bind(collection);
            vi.spyOn(collection, 'first').mockImplementation(() => read(first));
            return collection;
        };
        return query;
    }) as typeof db.kv.where);
    return { where, spy };
}

function observeChanges() {
    const changed = vi.fn();
    useHooks().addAction('chat.systemPrompt.default:action:update', changed);
    return changed;
}

// Fault inventory: an admitted A action waits for initial KV loading, then the
// mutable active DB becomes B before persistence; B's existing default must not
// be overwritten. Captured A load results must not replace a newer B cache.
// An unchanged action still persists and emits its existing public hook.
describe('default prompt workspace continuation with real KV', () => {
    it.each([
        ['switch', 'A-new'], ['switch', null],
        ['return', 'A-new'], ['return', null],
    ] as const)('keeps a suspended default preference write in its originating workspace (%s, %s)', async (transition, selection) => {
        const origin = await fixture('A');
        const target = await fixture('B');
        const { wait, release, reached } = createGate();
        const { where } = interceptRead(origin.db, first =>
            first().then(row => Dexie.Promise.resolve(wait()).then(() => row)));
        setActiveWorkspaceDb(origin.id);
        const prompt = useDefaultPrompt();
        const writing = selection === null ? prompt.clearDefaultPrompt() : prompt.setDefaultPrompt(selection);
        await reached;
        setActiveWorkspaceDb(target.id);
        if (transition === 'return') setActiveWorkspaceDb(origin.id);
        try { release(); await writing; }
        finally { release(); }
        expect((await target.db.kv.where('name').equals('default_system_prompt_id').first())?.value).toBe('B-existing');
        expect((await where('name').equals('default_system_prompt_id').first())?.value).toBe(selection);
        await prompt.ensureLoaded();
        expect(prompt.defaultPromptId.value).toBe(transition === 'return' ? selection : 'B-existing');
    });

    it.each(['success', 'failure'] as const)('does not publish a captured origin default after a newer destination load (%s)', async outcome => {
        const origin = await fixture('A');
        const target = await fixture('B');
        const { wait, release, reached } = createGate();
        interceptRead(origin.db, first =>
            first().then(row => Dexie.Promise.resolve(wait()).then(() => {
                if (outcome === 'failure') throw new Error('Synthetic old default read failure');
                return row;
            })));
        setActiveWorkspaceDb(origin.id);
        const prompt = useDefaultPrompt();
        const oldLoad = prompt.ensureLoaded();
        await reached;
        setActiveWorkspaceDb(target.id);
        try {
            await prompt.ensureLoaded();
            expect(prompt.defaultPromptId.value).toBe('B-existing');
            release(); await oldLoad;
            expect(prompt.defaultPromptId.value).toBe('B-existing');
            expect(await getDefaultPromptId()).toBe('B-existing');
        } finally { release(); await oldLoad; }
    });

    it('persists and reports a current-workspace preference normally', async () => {
        const current = await fixture('Current');
        setActiveWorkspaceDb(current.id);
        const changed = observeChanges();
        const prompt = useDefaultPrompt();
        await prompt.setDefaultPrompt('current-new');
        expect(prompt.defaultPromptId.value).toBe('current-new');
        expect(await getDefaultPromptId()).toBe('current-new');
        expect(changed).toHaveBeenCalledWith('current-new');
    });

    it('does not report an uncommitted preference when the KV write fails, and recovers on retry', async () => {
        const current = await fixture('Current');
        setActiveWorkspaceDb(current.id);
        const changed = observeChanges();
        const prompt = useDefaultPrompt();
        await prompt.ensureLoaded();
        vi.spyOn(current.db.kv, 'put').mockImplementationOnce(() =>
            Dexie.Promise.reject(new Error('Synthetic default preference write failure')));
        await expect(prompt.setDefaultPrompt('current-new')).rejects.toThrow('Synthetic default preference write failure');
        expect(await getDefaultPromptId()).toBe('Current-existing');
        expect(prompt.defaultPromptId.value).toBe('Current-existing');
        expect(changed).not.toHaveBeenCalled();
        await prompt.setDefaultPrompt('current-new');
        expect(prompt.defaultPromptId.value).toBe('current-new');
        expect(await getDefaultPromptId()).toBe('current-new');
        expect(changed).toHaveBeenCalledOnce();
    });

    it('suppresses old-workspace update hooks when an admitted KV write completes after switching', async () => {
        const origin = await fixture('A');
        const target = await fixture('B');
        setActiveWorkspaceDb(origin.id);
        const prompt = useDefaultPrompt();
        await prompt.ensureLoaded();
        const { wait, release, reached } = createGate();
        useHooks().addFilter('db.kv.upsertByName:filter:input', async record => {
            await wait(); return record;
        });
        const changed = observeChanges();
        const writing = prompt.setDefaultPrompt('A-new');
        await reached;
        setActiveWorkspaceDb(target.id);
        try { await prompt.ensureLoaded(); release(); await writing; }
        finally { release(); }
        expect((await origin.db.kv.where('name').equals('default_system_prompt_id').first())?.value).toBe('A-new');
        expect(await getDefaultPromptId()).toBe('B-existing');
        expect(prompt.defaultPromptId.value).toBe('B-existing');
        expect(changed).not.toHaveBeenCalled();
    });

    it('recovers the current default after an initial KV read failure', async () => {
        const current = await fixture('Current');
        const { spy: failedRead } = interceptRead(current.db, () =>
            Dexie.Promise.reject(new Error('Synthetic current default read failure')));
        setActiveWorkspaceDb(current.id);
        const prompt = useDefaultPrompt();
        await prompt.ensureLoaded();
        expect(prompt.defaultPromptId.value).toBeNull();
        failedRead.mockRestore();
        await prompt.ensureLoaded();
        expect(prompt.defaultPromptId.value).toBe('Current-existing');
        expect(await getDefaultPromptId()).toBe('Current-existing');
    });

    it('reports the committed default when a KV input filter transforms the preference', async () => {
        const current = await fixture('Current');
        setActiveWorkspaceDb(current.id);
        useHooks().addFilter('db.kv.upsertByName:filter:input', record => ({ ...record, value: 'canonical-default' }));
        const changed = observeChanges();
        const prompt = useDefaultPrompt();
        await prompt.setDefaultPrompt('requested-default');
        expect(await getDefaultPromptId()).toBe('canonical-default');
        expect(prompt.defaultPromptId.value).toBe('canonical-default');
        expect(changed).toHaveBeenCalledWith('canonical-default');
    });

    it('reports overlapping current-workspace writes in actual commit order', async () => {
        const current = await fixture('Current');
        setActiveWorkspaceDb(current.id);
        const prompt = useDefaultPrompt();
        await prompt.ensureLoaded();
        const { wait, release, reached } = createGate();
        useHooks().addFilter('db.kv.upsertByName:filter:input', async record => {
            if (record.value === 'first-admitted') { await wait(); }
            return record;
        });
        const changed = observeChanges();
        const first = prompt.setDefaultPrompt('first-admitted');
        await reached;
        try {
            await prompt.setDefaultPrompt('second-admitted');
            expect(await getDefaultPromptId()).toBe('second-admitted');
            expect(prompt.defaultPromptId.value).toBe('second-admitted');
            release(); await first;
            expect(await getDefaultPromptId()).toBe('first-admitted');
            expect(prompt.defaultPromptId.value).toBe('first-admitted');
            expect(changed.mock.calls).toEqual([['second-admitted'], ['first-admitted']]);
        } finally { release(); await first; }
    });
});
