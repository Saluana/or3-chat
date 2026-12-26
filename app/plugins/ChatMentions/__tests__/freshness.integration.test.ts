import { observeSyncAction } from '~/core/sync/sync-observers';
import 'fake-indexeddb/auto';
import Dexie from 'dexie';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getDb, setActiveWorkspaceDb, evictWorkspaceDb } from '~/db/client';
import { createHookEngine } from '~/core/hooks/hooks';
import { createTypedHookEngine } from '~/core/hooks/typed-hooks';
import { setHookEngine, useHooks } from '~/core/hooks/useHooks';
import type { Message } from '~/db/schema';
import * as orama from '~/core/search/orama';
import { searchDocumentAiMentions } from '~/utils/documents/document-ai-context';
import { initMentionsIndex, resetIndex, resolveMention, searchMentionIndex } from '../useChatMentions';

vi.mock('#imports', async () => ({
    useAppConfig: () => ({}), useRuntimeConfig: () => ({ public: { ssrAuthEnabled: false } }),
    useHooks: (await import('~/core/hooks/useHooks')).useHooks,
}));
vi.mock('~/composables/useOr3Config', () => ({ useOr3Config: () => ({ features: { mentions: { enabled: true } } }), isMentionSourceEnabled: () => true }));
vi.mock('~/utils/errors', () => ({ reportError: vi.fn() }));

let workspaces: Array<{ id: string; name: string }> = [];
let dispose: (() => void) | undefined;
async function workspace() {
    const id = `mention-freshness-${crypto.randomUUID()}`;
    const db = setActiveWorkspaceDb(id); workspaces.push({ id, name: db.name });
    return db;
}
const mention = { id: 'doc', source: 'document' as const, label: 'Original title' };
const editorContent = { type: 'doc', content: [{ type: 'mention', attrs: mention }] };
beforeEach(async () => {
    setHookEngine(createTypedHookEngine(createHookEngine()));
    resetIndex();
    const db = await workspace();
    await db.posts.put({ id: 'doc', postType: 'doc', title: 'Fresh title', content: JSON.stringify({ type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Fresh body' }] }] }),
        clock: 1, created_at: 1, updated_at: 1, deleted: false });
    await db.threads.put({ id: 'chat', title: 'Fresh chat', clock: 1, created_at: 1, updated_at: 1,
        deleted: false, status: 'ready', pinned: false, forked: false });
});
afterEach(async () => {
    dispose?.(); dispose = undefined; resetIndex(); setHookEngine(null); setActiveWorkspaceDb(null);
    for (const { id, name } of workspaces) { evictWorkspaceDb(id); await Dexie.delete(name); }
    workspaces = []; vi.restoreAllMocks();
});
async function installPlugin() {
    const plugin = (await import('../../mentions.client')).default;
    await (plugin as unknown as (app: unknown) => Promise<void>)({ vueApp: { onUnmount: (fn: () => void) => { dispose = fn; } } });
}

// Real database and AI filter boundary. Failure modes: stale labels or
// tombstones enter the prompt, late reads cross workspaces, a no-context send
// leaks editor state into the next send.
describe('mention freshness', () => {
    it.each(['sync.bootstrap:action:complete', 'sync.pull:action:applied', 'sync.rescan:action:completed'] as const)(
        'invalidates on every committed %s despite a hung earlier observer', async name => {
            const hooks = useHooks();
            let release!: () => void;
            const hung = vi.fn(() => new Promise<void>(resolve => { release = resolve; }));
            hooks._engine.addAction(name, hung, 0);
            await installPlugin();
            await useHooks().doAction('editor:request-extensions');
            const extensions = await useHooks().applyFilters('ui.chat.editor:filter:extensions', []);
            const mentionExtension = (extensions as Array<{ name: string; options: { suggestion: { items(input: { query: string }): Promise<Array<{ label: string }>> } } }>).find(extension => extension.name === 'mention')!;
            const search = (query: string) => mentionExtension.options.suggestion.items({ query });
            try {
                expect((await search('Fresh')).map(item => item.label)).toContain('Fresh title');
                for (const title of ['Renamed once', 'Renamed twice']) {
                    await getDb().posts.update('doc', { title });
                    await observeSyncAction(hooks, name, { scope: { workspaceId: workspaces[0]!.id } } as never);
                    expect((await search('Renamed')).map(item => item.label)).toContain(title);
                }
                expect(hung).toHaveBeenCalledTimes(1);
            } finally { release?.(); }
        }
    );

    it('distinguishes an exhaustive miss from a search that needs fallback', async () => {
        expect(await searchMentionIndex('absent')).toBeNull();
        await initMentionsIndex();
        expect(await searchMentionIndex('absent')).toEqual([]);
        expect(await searchMentionIndex('absent', undefined, title => title === 'Fresh title')).toBeNull();
        expect(await searchMentionIndex('fresh', {
            currentDocumentId: 'doc', conversationsEnabled: false,
        })).toEqual([]);

        vi.spyOn(orama, 'searchWithIndex').mockImplementationOnce(async () => {
            resetIndex();
            return { hits: [] };
        });
        expect(await searchMentionIndex('absent')).toBeNull();
    });

    it('skips workspace scans only for current document editor misses', async () => {
        await installPlugin();
        const db = getDb();
        const search = (query: string) => searchDocumentAiMentions(query, {
            currentDocumentId: 'self', documentsEnabled: true, conversationsEnabled: true, maxPerGroup: 1,
        });
        expect((await search(' REsH ')).map(item => item.id)).toEqual(['doc', 'chat']);
        const posts = vi.spyOn(db.posts, 'where');
        const threads = vi.spyOn(db.threads, 'filter');
        expect(await search('absent')).toEqual([]);
        expect(posts).not.toHaveBeenCalled();
        expect(threads).not.toHaveBeenCalled();

        // Direct writes bypass the plugin. A same-count rename must still be found.
        await db.posts.update('doc', { title: 'Previously absent' });
        expect((await search('absent')).map(item => item.id)).toEqual(['doc']);
        await db.threads.update('chat', { title: 'Alternate' });
        expect((await search('ternate')).map(item => item.id)).toEqual(['chat']);

        await useHooks().doAction('db.documents.update:action:after', {} as never);
        expect((await search('absent')).map(item => item.id)).toEqual(['doc']);
        posts.mockClear();
        threads.mockClear();
        expect(await search('missing')).toEqual([]);
        expect(posts).not.toHaveBeenCalled();
        expect(threads).not.toHaveBeenCalled();
    });

    it('uses the editor snapshot belonging to this request instead of another pending composer', async () => {
        await installPlugin();
        await getDb().posts.put({ id: 'other', postType: 'doc', title: 'Other composer secret', content: 'Unrelated evidence',
            clock: 1, created_at: 1, updated_at: 1, deleted: false });
        await useHooks().doAction('ui.chat.editor:action:before_send', { type: 'doc', content: [{ type: 'mention',
            attrs: { id: 'other', source: 'document', label: 'Other composer secret' } }] } as never);
        const result = await useHooks().applyFilters('ai.chat.messages:filter:before_send', {
            messages: [{ role: 'user', content: 'Read my reference' }], editorDoc: editorContent,
        } as never);
        expect(JSON.stringify(result)).toContain('Fresh title');
        expect(JSON.stringify(result)).not.toContain('Other composer secret');
    });

    it('resolves the current document title and text through the send filter', async () => {
        await installPlugin();
        const result = await useHooks().applyFilters('ai.chat.messages:filter:before_send', {
            messages: [{ role: 'user', content: 'Read this', editorContent }],
        } as never);
        expect(JSON.stringify(result)).toContain('Referenced Document: Fresh title');
        expect(JSON.stringify(result)).toContain('Fresh body');
        const context = (result as { messages: unknown[] }).messages[0];
        expect(JSON.stringify(context)).not.toContain('Original title');
    });

    it('excludes deleted messages and resolves the current chat label', async () => {
        const db = getDb();
        for (const [index, deleted, text] of [[0, false, 'Visible text'], [1, true, 'Deleted secret']] as const) {
            await db.messages.put({ id: `m${index}`, thread_id: 'chat', index, role: 'user', deleted,
                data: { content: text }, clock: 1, created_at: 1, updated_at: 1 } as Message);
        }
        const context = await resolveMention({ id: 'chat', source: 'chat', label: 'Old chat' });
        expect(context).toContain('Visible text');
        expect(context).toContain('Fresh chat');
        expect(context).not.toContain('Deleted secret');
    });

    it('discards a reference when the workspace switches away and back during its read', async () => {
        const db = getDb(); const originalId = workspaces[0]!.id;
        const get = db.posts.get.bind(db.posts);
        let release!: () => void;
        const gate = new Promise<void>(resolve => { release = resolve; });
        const spy = vi.spyOn(db.posts, 'get').mockImplementationOnce(((...args: Parameters<typeof get>) =>
            Dexie.Promise.resolve(get(...args)).then(async row => { await gate; return row; })
        ) as typeof db.posts.get);
        const pending = resolveMention(mention);
        await vi.waitFor(() => expect(spy).toHaveBeenCalled());
        await workspace(); setActiveWorkspaceDb(originalId); release();
        expect(await pending).toBeNull();
    });

    it('does not reuse an editor action snapshot on a later unrelated send', async () => {
        await installPlugin();
        await getDb().posts.update('doc', { deleted: true });
        await useHooks().doAction('ui.chat.editor:action:before_send', editorContent as never);
        await useHooks().applyFilters('ai.chat.messages:filter:before_send', { messages: [{ role: 'user', content: 'First' }] } as never);
        await getDb().posts.update('doc', { deleted: false, content: JSON.stringify({ type: 'doc', content: [{ type: 'text', text: 'Fresh body' }] }) });
        const payload = { messages: [{ role: 'user', content: 'Unrelated next turn' }] };
        const result = await useHooks().applyFilters('ai.chat.messages:filter:before_send', payload as never);
        expect(result).toEqual(payload);
    });

    it('invalidates titles on writes but rebuilds the index only for the next search', async () => {
        await installPlugin();
        await useHooks().doAction('editor:request-extensions');
        const extensions = await useHooks().applyFilters('ui.chat.editor:filter:extensions', []);
        const mention = (extensions as Array<{ name: string; options: {
            suggestion: { items(input: { query: string }): Promise<Array<{ label: string }>> };
        } }>).find(extension => extension.name === 'mention')!;
        const search = (query: string) => mention.options.suggestion.items({ query });
        expect((await search('Fresh')).map(item => item.label)).toContain('Fresh title');
        const scan = vi.spyOn(getDb().threads, 'toArray');
        await getDb().posts.update('doc', { title: 'Renamed title', clock: 2 });
        await useHooks().doAction('db.documents.update:action:after', {} as never);
        await new Promise(resolve => setTimeout(resolve, 250));
        expect(scan).not.toHaveBeenCalled();
        expect((await search('Renamed')).map(item => item.label)).toContain('Renamed title');
        expect(scan).toHaveBeenCalledTimes(1);
    });
});
