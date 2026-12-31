import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { installTestHooks } from './fixtures/hooks';
import { posts, workspace } from './fixtures/posts';
import * as util from '../util';

import {
    type PromptRow,
    createPrompt,
    getPrompt,
    normalizePromptTags,
    parsePromptMeta,
    updatePrompt,
    softDeletePrompt,
    hardDeletePrompt,
} from '../prompts';

vi.mock('../client', () => import('./fixtures/posts'));

let hookEngine: ReturnType<typeof installTestHooks>;

beforeEach(() => {
    hookEngine = installTestHooks();
    posts.rows.clear();
    workspace.generation = 0;
    vi.spyOn(util, 'newId').mockReturnValue('prompt-1');
    vi.spyOn(util, 'nowSec').mockReturnValue(1000);
});
afterEach(() => { vi.restoreAllMocks(); });

describe('prompt hooks integration', () => {
    it('createPrompt works without db.transaction and applies filters', async () => {
        hookEngine.addFilter(
            'db.prompts.create:filter:input',
            (entity) => ({
                ...entity,
                name: `filtered:${entity.name}`,
            })
        );

        const created = await createPrompt({
            title: 'hello',
            content: { type: 'doc', content: [] },
        });

        expect(created.title).toBe('filtered:hello');
        const stored = (await posts.get(created.id)) as PromptRow;
        expect(stored).toBeDefined();
        expect(stored.title).toBe('filtered:hello');
    });

    it('updatePrompt works without db.transaction and persists updates', async () => {
        posts.rows.set('prompt-1', {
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
        const stored = (await posts.get('prompt-1')) as PromptRow;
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
        posts.rows.set('legacy-prompt', {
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
        posts.rows.set('prompt-1', {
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
    it.each(['create', 'update', 'delete'] as const)('rejects a workspace round trip during %s', async operation => {
        if (operation !== 'create') await createPrompt({ title: 'Base' });
        const before = operation === 'delete'
            ? 'db.prompts.delete:action:hard:before'
            : `db.prompts.${operation}:action:before` as const;
        hookEngine.addAction(before, () => { workspace.generation++; });
        await expect(operation === 'create' ? createPrompt() : operation === 'update'
            ? updatePrompt('prompt-1', { title: 'Changed' }) : hardDeletePrompt('prompt-1')).rejects.toThrow(/workspace changed/);
        expect(posts.rows.get('prompt-1')?.title).toBe(operation === 'create' ? undefined : 'Base');
    });

    it('permanently removes a soft-deleted prompt', async () => {
        const { id } = await createPrompt();
        await softDeletePrompt(id);
        expect(posts.rows.get(id)!.deleted).toBe(true);
        await hardDeletePrompt(id);
        expect(posts.rows.has(id)).toBe(false);
    });

    it('cannot resurrect a prompt deleted during update or read it as a system prompt', async () => {
        const { id } = await createPrompt();
        hookEngine.addAction('db.prompts.update:action:before', () => softDeletePrompt(id));
        await expect(updatePrompt(id, { title: 'Late' })).rejects.toThrow(/conflict/);
        expect(await getPrompt(id)).toBeUndefined();
        expect(posts.rows.get(id)!.deleted).toBe(true);
    });

    it('refuses deletion after an edit with the same clock', async () => {
        const { id } = await createPrompt();
        hookEngine.addAction('db.prompts.delete:action:hard:before', () => { posts.rows.get(id)!.title = 'New'; });
        await expect(hardDeletePrompt(id)).rejects.toThrow(/conflict/);
        expect((await getPrompt(id))?.title).toBe('New');
    });
});
