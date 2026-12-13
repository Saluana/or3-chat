import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { PromptRow } from '../prompts';

function createTestHookEngine() {
    const filters = new Map<string, Function[]>();
    const actions = new Map<string, Function[]>();
    return {
        addFilter(name: string, fn: Function) {
            const arr = filters.get(name) || [];
            arr.push(fn);
            filters.set(name, arr);
        },
        addAction(name: string, fn: Function) {
            const arr = actions.get(name) || [];
            arr.push(fn);
            actions.set(name, arr);
        },
        async applyFilters<T>(name: string, value: T, ...args: any[]) {
            const arr = filters.get(name) || [];
            let v: any = value;
            for (const f of arr) {
                const res = await f(v, ...args);
                if (res !== undefined) v = res;
            }
            return v as T;
        },
        async doAction(name: string, ...args: any[]) {
            const arr = actions.get(name) || [];
            for (const f of arr) {
                try {
                    await f(...args);
                } catch {
                    /* intentionally empty */
                }
            }
        },
        removeAllCallbacks() {
            filters.clear();
            actions.clear();
        },
    } as any;
}

const hookEngine = createTestHookEngine();
vi.mock('#app', () => ({ useNuxtApp: () => ({ $hooks: hookEngine }) }));

const tableState = vi.hoisted(() => {
    const rows = new Map<string, any>();
    return {
        rows,
        generation: 0,
        clear() {
            rows.clear();
        },
        clone<T>(value: T): T {
            return JSON.parse(JSON.stringify(value));
        },
    };
});

vi.mock('../client', () => {
    const state = tableState;
    const posts = {
        __rows: state.rows,
        __clear: () => state.clear(),
        async delete(id: string) { state.rows.delete(id); },
        async put(row: any) {
            state.rows.set(row.id, state.clone(row));
            return row.id;
        },
        async get(id: string) {
            const value = state.rows.get(id);
            return value ? state.clone(value) : undefined;
        },
    };
    const db = { posts, isOpen: () => true };
    return { db, getDb: () => db, getWorkspaceGeneration: () => state.generation };
});

vi.mock('../util', async (importOriginal) => ({
    newId: vi.fn(() => 'prompt-1'),
    nowSec: vi.fn(() => 1000),
    nextClock: vi.fn((clock?: number) => (clock ?? 0) + 1),
    getWriteTxTableNames: vi.fn((await importOriginal<typeof import('../util')>()).getWriteTxTableNames),
}));

import {
    createPrompt,
    getPrompt,
    normalizePromptTags,
    parsePromptMeta,
    updatePrompt,
    softDeletePrompt,
    hardDeletePrompt,
} from '../prompts';
import { db } from '../client';

const postsTable = db.posts as any;

describe('prompt hooks integration', () => {
    beforeEach(() => {
        hookEngine.removeAllCallbacks();
        postsTable.__clear();
    });

    it('createPrompt works without db.transaction and applies filters', async () => {
        hookEngine.addFilter(
            'db.prompts.create:filter:input',
            (entity: { name: string; text: string }) => ({
                ...entity,
                name: `filtered:${entity.name}`,
            })
        );

        const created = await createPrompt({
            title: 'hello',
            content: { type: 'doc', content: [] },
        });

        expect(created.title).toBe('filtered:hello');
        const stored = (await postsTable.get(created.id)) as PromptRow;
        expect(stored).toBeDefined();
        expect(stored.title).toBe('filtered:hello');
    });

    it('updatePrompt works without db.transaction and persists updates', async () => {
        postsTable.__rows.set('prompt-1', {
            id: 'prompt-1',
            title: 'old',
            content: JSON.stringify({ type: 'doc', content: [] }),
            postType: 'prompt',
            created_at: 1000,
            updated_at: 1000,
            deleted: false,
            meta: JSON.stringify({
                tags: ['Writing'],
                favorite: true,
            }),
            clock: 1,
        });

        const updated = await updatePrompt('prompt-1', {
            title: 'new title',
            content: {
                type: 'doc',
                content: [{ type: 'paragraph', content: [] }],
            },
        });

        expect(updated).toBeDefined();
        expect(updated!.title).toBe('new title');
        const stored = (await postsTable.get('prompt-1')) as PromptRow;
        expect(stored.title).toBe('new title');
        expect(parsePromptMeta(stored.meta)).toEqual({
            tags: ['Writing'],
            favorite: true,
        });
    });

    it('normalizes prompt tags and persists favorite metadata', async () => {
        const created = await createPrompt({
            title: 'Tagged',
            tags: [' Writing ', 'writing', '', 'Research'],
            favorite: true,
        });

        expect(created.tags).toEqual(['Writing', 'Research']);
        expect(created.favorite).toBe(true);
        expect(normalizePromptTags(['One', ' one ', 2, null])).toEqual([
            'One',
        ]);
    });

    it('defaults invalid legacy metadata without losing prompt content', async () => {
        postsTable.__rows.set('legacy-prompt', {
            id: 'legacy-prompt',
            title: 'Legacy',
            content: JSON.stringify({
                type: 'doc',
                content: [{ type: 'paragraph', content: [] }],
            }),
            postType: 'prompt',
            created_at: 1000,
            updated_at: 1000,
            deleted: false,
            meta: 'not-json',
            clock: 1,
        });

        const prompt = await getPrompt('legacy-prompt');

        expect(prompt).toMatchObject({
            title: 'Legacy',
            tags: [],
            favorite: false,
        });
        expect(prompt?.content?.type).toBe('doc');
    });

    it('normalizes metadata patches and preserves them during later autosaves', async () => {
        postsTable.__rows.set('prompt-1', {
            id: 'prompt-1',
            title: 'Prompt',
            content: JSON.stringify({ type: 'doc', content: [] }),
            postType: 'prompt',
            created_at: 1000,
            updated_at: 1000,
            deleted: false,
            meta: '',
            clock: 1,
        });

        await updatePrompt('prompt-1', {
            tags: [' Coding ', 'coding', 'Review'],
            favorite: true,
        });
        const autosaved = await updatePrompt('prompt-1', {
            content: {
                type: 'doc',
                content: [{ type: 'paragraph', content: [] }],
            },
        });

        expect(autosaved).toMatchObject({
            tags: ['Coding', 'Review'],
            favorite: true,
        });
    });
});

describe('prompt write fences', () => {
    beforeEach(() => {
        hookEngine.removeAllCallbacks();
        postsTable.__clear();
    });

    it.each(['create', 'update', 'delete'])('rejects a workspace round trip during %s', async operation => {
        if (operation !== 'create') await createPrompt({ title: 'Base' });
        hookEngine.addAction(`db.prompts.${operation}:action:${operation === 'delete' ? 'hard:' : ''}before`,
            () => { tableState.generation++; });
        await expect(operation === 'create' ? createPrompt() : operation === 'update'
            ? updatePrompt('prompt-1', { title: 'Changed' }) : hardDeletePrompt('prompt-1')).rejects.toThrow(/workspace changed/);
        expect(tableState.rows.get('prompt-1')?.title).toBe(operation === 'create' ? undefined : 'Base');
    });

    it('permanently removes a soft-deleted prompt', async () => {
        const { id } = await createPrompt();
        await softDeletePrompt(id);
        expect(tableState.rows.get(id).deleted).toBe(true);
        await hardDeletePrompt(id);
        expect(tableState.rows.has(id)).toBe(false);
    });

    it('cannot resurrect a prompt deleted during update or read it as a system prompt', async () => {
        const { id } = await createPrompt();
        hookEngine.addAction('db.prompts.update:action:before', () => softDeletePrompt(id));
        await expect(updatePrompt(id, { title: 'Late' })).rejects.toThrow(/conflict/);
        expect(await getPrompt(id)).toBeUndefined();
        expect(tableState.rows.get(id).deleted).toBe(true);
    });

    it('refuses deletion after an edit with the same clock', async () => {
        const { id } = await createPrompt();
        hookEngine.addAction('db.prompts.delete:action:hard:before', () => { tableState.rows.get(id).title = 'New'; });
        await expect(hardDeletePrompt(id)).rejects.toThrow(/conflict/);
        expect((await getPrompt(id))?.title).toBe('New');
    });
});
