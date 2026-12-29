import { describe, expect, it, vi } from 'vitest';
import { createChatPaletteSource, buildChatResources } from '../sources/chat-source';
import { createDocumentPaletteSource, postToDocumentResource } from '../sources/document-source';
import { projectToResource } from '../sources/project-source';
import { createImagePaletteSource, fileMetaToResource, isImageFileMeta } from '../sources/image-source';
import { postToPluginResource } from '../sources/plugin-post-source';
import { EMPTY_CHAT_COMMAND_IDS, homeCommandEnabled } from '~/theme/_shared/chat-empty-state';
import { createDefaultCoreCommandSpecs } from '../sources/command-source';
import { postToPromptResource } from '../sources/prompt-source';
import type { PaletteLoadContext } from '../types';

const context: PaletteLoadContext = {
    workspaceId: 'ws',
    workspaceGeneration: 1,
    getDb: async () => ({}),
    canOpenNewPane: () => true,
};

describe('palette source adapters', () => {
    it.each([true, false])('matches initial Home shortcuts with dashboard enabled = %s', dashboard => {
        const specs = createDefaultCoreCommandSpecs({
            isFeatureEnabled: feature => feature !== 'dashboard' || dashboard,
        });
        for (const id of EMPTY_CHAT_COMMAND_IDS) {
            const command = specs.find(spec => spec.id === id);
            expect(command).toBeDefined();
            expect(homeCommandEnabled(id, dashboard)).toBe(command?.enabled !== false);
        }
    });

    it('loads complete chat history in bounded reads and stops reading after cancellation', async () => {
        const { Or3DB } = await import('~/db/client');
        const db = new Or3DB(`palette-pages-${crypto.randomUUID()}`);
        const base = { created_at: 1, updated_at: 1, clock: 1, deleted: false };
        const reads: number[] = [];
        let cancel: AbortController | undefined;
        db.use({
            stack: 'dbcore',
            name: 'read-budget',
            create(down) {
                return {
                    ...down,
                    table(name) {
                        const table = down.table(name);
                        return {
                            ...table,
                            async query(request) {
                                const result = await table.query(request);
                                if (name === db.messages.name) {
                                    reads.push(result.result.length);
                                    cancel?.abort();
                                }
                                return result;
                            },
                        };
                    },
                };
            },
        });
        try {
            await db.threads.bulkPut([
                {
                    ...base,
                    id: 'root',
                    title: 'Root',
                    status: 'ready',
                    pinned: false,
                    forked: false,
                },
                {
                    ...base,
                    id: 'branch',
                    title: 'Branch',
                    status: 'ready',
                    pinned: false,
                    forked: true,
                    parent_thread_id: 'root',
                    branch_mode: 'reference',
                    anchor_message_id: 'm-0004',
                },
            ]);
            await db.messages.bulkPut(
                Array.from({ length: 1201 }, (_, index) => ({
                    ...base,
                    id: `m-${String(index).padStart(4, '0')}`,
                    thread_id: 'root',
                    index,
                    role: index === 4 ? 'tool' : 'user',
                    // Legacy order_key omissions, non-visible anchors and unused payloads.
                    data: {
                        content: `Visible ${index}`,
                        result: 'irrelevant tool bytes'.repeat(100),
                    },
                }))
            );
            await db.messages.update('m-1196', { deleted: true });
            await db.messages.update('m-1197', {
                role: 'assistant',
                data: {
                    type: 'workflow-execution',
                    finalOutput: 'Workflow conclusion',
                    content: 'private workflow state',
                },
            });
            await db.messages.update('m-1198', {
                data: { text: 'Legacy text field' },
            });
            await db.messages.update('m-1199', {
                data: { content: 'superseded answer', superseded_by: 'm-1200' },
            });
            reads.length = 0;
            const source = createChatPaletteSource();
            const localContext = { ...context, getDb: async () => db };
            const resources = await source.load(localContext);
            const root = resources.find(
                (resource) => resource.recordId === 'root'
            )!;
            expect(root.metadata?.messageCount).toBe(1198);
            expect(root.content).toContain('Visible 1200');
            expect(root.content).toContain(
                'Workflow conclusion\nLegacy text field\nVisible 1200'
            );
            expect(root.content).not.toContain('Visible 1196');
            expect(root.content).not.toContain('superseded answer');
            expect(root.content).not.toContain('private workflow state');
            expect(root.content).not.toContain('irrelevant tool bytes');
            expect(
                resources.find((resource) => resource.recordId === 'branch')
                    ?.content
            ).toBe('Visible 0\nVisible 1\nVisible 2\nVisible 3');
            // A transfer budget, independent of the implementation's page size.
            expect(Math.max(...reads)).toBeLessThanOrEqual(1000);
            expect(reads.reduce((sum, count) => sum + count, 0)).toBe(1201);
            reads.length = 0;
            cancel = new AbortController();
            await expect(
                source.load({ ...localContext, signal: cancel.signal })
            ).rejects.toMatchObject({ name: 'AbortError' });
            expect(
                reads.reduce((sum, count) => sum + count, 0)
            ).toBeLessThanOrEqual(1000);
        } finally {
            await db.delete();
        }
    });

    it('refreshes only affected conversations and reference descendants using indexed reads', async () => {
        const { Or3DB } = await import('~/db/client');
        const db = new Or3DB(`palette-delta-${crypto.randomUUID()}`);
        const row = (id: string, parent?: string, mode = 'reference') => ({ id, title: id,
            updated_at: 1, created_at: 1, clock: 1, deleted: false, pinned: false,
            forked: !!parent, status: 'ready' as const,
            ...(parent ? { parent_thread_id: parent, branch_mode: mode, anchor_message_id: `m-${parent}` } : {}),
        });
        try {
            await db.threads.bulkPut([row('root'), row('branch', 'root'), row('child', 'branch'),
                row('copy', 'root', 'copy'), ...Array.from({ length: 50 }, (_, i) => row(`unrelated-${i}`))] as never[]);
            await db.messages.bulkPut((await db.threads.toArray()).map(thread => ({
                id: `m-${thread.id}`, thread_id: thread.id, role: 'user', index: 0,
                data: { content: `body ${thread.id}` }, deleted: false, created_at: 1, updated_at: 1, clock: 1,
            })) as never[]);
            const source = createChatPaletteSource();
            const localContext = { ...context, getDb: async () => db };
            await db.messages.update('m-root', { data: { content: 'revised ancestor' } });
            const expected = (await source.load(localContext)).filter(resource => ['root', 'branch', 'child'].includes(resource.recordId));
            const threadScan = vi.spyOn(db.threads, 'toArray');
            const messageScan = vi.spyOn(db.messages, 'toArray');
            const delta = await source.loadRecords!(localContext, ['root']);
            expect([...delta.resources].sort((a, b) => a.key.localeCompare(b.key))).toEqual(expected.sort((a, b) => a.key.localeCompare(b.key)));
            expect(delta.resources.find(resource => resource.recordId === 'child')?.content).toContain('revised ancestor');
            expect(threadScan).not.toHaveBeenCalled();
            expect(messageScan).not.toHaveBeenCalled();
            await db.threads.update('child', { deleted: true });
            expect((await source.loadRecords!(localContext, ['child'])).removedKeys).toEqual(['chat:child']);
            threadScan.mockRestore(); messageScan.mockRestore();
        } finally { await db.delete(); }
    });

    it('pins a reference branch to the answer linked by its tool anchor on full load', async () => {
        const { Or3DB } = await import('~/db/client');
        const db = new Or3DB(`palette-tool-anchor-${crypto.randomUUID()}`);
        const base = { created_at: 1, updated_at: 1, clock: 1, deleted: false };
        const thread = { ...base, status: 'ready' as const, pinned: false, forked: false };
        const row = { ...base, thread_id: 'root' };
        const revision = { answer_revision_group: 'group', answer_revision_id: 'old' };
        try {
            await db.threads.bulkPut([
                { ...thread, id: 'root', title: 'Root' },
                { ...thread, id: 'branch', title: 'Branch', forked: true, branch_mode: 'reference',
                    parent_thread_id: 'root', anchor_message_id: 'tool' },
            ]);
            await db.messages.bulkPut([
                { ...row, id: 'old', index: 0, role: 'user',
                    data: { ...revision, content: 'Original', superseded_by: 'new' } },
                { ...row, id: 'answer', index: 1, role: 'assistant',
                    data: { ...revision, content: 'First answer', superseded_by: 'new' } },
                { ...row, id: 'tool', index: 2, role: 'tool',
                    data: { parent_assistant_id: 'answer', content: 'Tool output' } },
                { ...row, id: 'new', index: 3, role: 'user',
                    data: { ...revision, answer_revision_id: 'new', content: 'Replacement' } },
            ]);
            const source = createChatPaletteSource();
            const local = { ...context, getDb: async () => db };
            const delta = await source.loadRecords!(local, ['branch']);
            expect(delta.resources[0]?.content).toBe('Original\nFirst answer');
            const full = await source.load(local);
            expect(full.find(item => item.recordId === 'branch')).toEqual(delta.resources[0]);
        } finally { await db.delete(); }
    });

    it('retains visible history across more than 128 reference generations', () => {
        const threads = Array.from({ length: 130 }, (_, index) => ({
            id: `thread-${index}`, title: `Branch ${index}`, deleted: false, updated_at: 1,
            ...(index ? { parent_thread_id: `thread-${index - 1}`, branch_mode: 'reference', anchor_message_id: `message-${index - 1}` } : {}),
        }));
        const messages = threads.map((thread, index) => ({
            id: `message-${index}`, thread_id: thread.id, role: 'user', index: 0,
            data: { content: `Generation ${index}` }, deleted: false, created_at: 1, updated_at: 1, clock: 1,
        }));
        const leaf = buildChatResources(threads as never[], messages as never[], context).at(-1);
        expect(leaf?.metadata?.incomplete).toBe(false);
        expect(leaf?.metadata?.messageCount).toBe(130);
        expect(leaf?.content).toContain('Generation 0');
        expect(leaf?.content).toContain('Generation 129');
    });
    it('searches reference ancestry only through its exact anchor across generations', () => {
        const threads = [
            { id: 'root', title: 'Root', deleted: false, updated_at: 1 },
            { id: 'branch', title: 'Branch', deleted: false, updated_at: 2,
                parent_thread_id: 'root', branch_mode: 'reference', anchor_message_id: 'root-one', anchor_index: 0 },
            { id: 'child', title: 'Child', deleted: false, updated_at: 3,
                parent_thread_id: 'branch', branch_mode: 'reference', anchor_message_id: 'branch-one', anchor_index: 0 },
        ];
        const row = (id: string, thread_id: string, index: number, content: string) => ({
            id, thread_id, index, role: 'user', data: { content }, deleted: false,
            created_at: 1, updated_at: 1, clock: 1,
        });
        const resources = buildChatResources(threads as never[], [
            row('root-one', 'root', 0, 'root included'),
            row('root-two', 'root', 1, 'root excluded'),
            row('branch-one', 'branch', 0, 'branch included'),
            row('branch-two', 'branch', 1, 'branch excluded'),
            row('child-one', 'child', 0, 'child local'),
        ] as never[], context);
        expect(resources.find((resource) => resource.recordId === 'child')?.content)
            .toBe('root included\nbranch included\nchild local');
    });

    it('indexes only current visible conversational text in canonical order', () => {
        const thread = { id: 'visible', title: 'Visible', deleted: false, updated_at: 1 };
        const row = (id: string, role: string, index: number, data: object) => ({
            id, role, index, data, thread_id: 'visible', deleted: false,
            created_at: 1, updated_at: 1, clock: 1,
        });
        const resources = buildChatResources([thread as never], [
            row('later', 'assistant', 3, { content: 'current answer', reasoning: 'private reasoning' }),
            row('tool', 'tool', 2, { content: 'raw tool secret' }),
            row('old', 'assistant', 1, { content: 'superseded secret', superseded_by: 'later' }),
            row('first', 'user', 0, { content: 'visible question' }),
            { ...row('deleted', 'user', 4, { content: 'deleted secret' }), deleted: true },
            row('system', 'system', 5, { content: 'system secret' }),
        ] as never[], context);
        expect(resources[0]?.content).toBe('visible question\ncurrent answer');
        expect(resources[0]?.metadata?.messageCount).toBe(2);
        expect(resources).toHaveLength(1);
        expect(resources[0]?.secondaryActions).toHaveLength(1);
    });

    it('indexes TipTap document bodies', () => {
        const resource = postToDocumentResource(
            {
                id: 'd1',
                title: 'Notes',
                content: JSON.stringify({
                    type: 'doc',
                    content: [
                        {
                            type: 'paragraph',
                            content: [{ type: 'text', text: 'body phrase' }],
                        },
                    ],
                }),
                postType: 'doc',
                created_at: 1,
                updated_at: 2,
                deleted: false,
                clock: 1,
            } as never,
            context
        );
        expect(resource.content).toContain('body phrase');
    });

    it('refreshes edited and removed documents without hydrating unrelated bodies', async () => {
        const { Or3DB } = await import('~/db/client');
        const { PaletteSourceIndex } = await import('../source-index');
        const db = new Or3DB(`palette-document-delta-${crypto.randomUUID()}`);
        const index = new PaletteSourceIndex('document');
        const document = (id: string, body: string) => ({
            id, title: id, postType: 'doc', deleted: false, meta: '',
            created_at: 1, updated_at: 1, clock: 1,
            content: JSON.stringify({ type: 'doc', content: [
                { type: 'paragraph', content: [{ type: 'text', text: body }] },
            ] }),
        });
        const hydrated: string[] = [];
        db.posts.hook('reading', post => { if (post) hydrated.push(post.id); return post; });
        try {
            await db.posts.bulkPut([
                document('edited', 'beforeword'), document('trashed', 'trash phrase'),
                document('deleted', 'delete phrase'), document('changed-type', 'changed phrase'),
                document('tombstone', 'soft deleted phrase'),
                ...Array.from({ length: 50 }, (_, i) => document(`unrelated-${i}`, 'unrelated body')),
            ]);
            const source = createDocumentPaletteSource();
            const localContext = { ...context, getDb: async () => db };
            await index.replaceAll(await source.load(localContext));
            await db.posts.update('edited', { content: document('edited', 'afterwords').content });
            await db.posts.update('trashed', { meta: JSON.stringify({
                'or3.workspace-item': { version: 1, trashed_at: 123 },
            }) });
            await db.posts.delete('deleted');
            await db.posts.update('changed-type', { postType: 'example-note' });
            await db.posts.update('tombstone', { deleted: true });
            hydrated.length = 0;

            const delta = await source.loadRecords!(localContext, [
                'edited', 'trashed', 'deleted', 'changed-type', 'tombstone', 'missing', 'edited',
            ]);
            expect(hydrated.sort()).toEqual(['changed-type', 'edited', 'tombstone', 'trashed']);
            expect(delta.resources.map(resource => resource.key)).toEqual(['document:edited']);
            expect(delta.removedKeys).toEqual([
                'document:trashed', 'document:deleted', 'document:changed-type', 'document:tombstone', 'document:missing',
            ]);
            for (const key of delta.removedKeys) await index.removeResource(key);
            for (const resource of delta.resources) await index.upsertResource(resource);
            expect((await index.search({ term: 'afterwords' })).results.map(result => result.key))
                .toEqual(['document:edited']);
            expect((await index.search({ term: 'beforeword' })).results).toEqual([]);
            expect(index.getResources().filter(resource => resource.recordId.startsWith('unrelated-')))
                .toHaveLength(50);

            await db.posts.update('trashed', { meta: '' });
            const restored = await source.loadRecords!(localContext, ['trashed']);
            expect(restored.resources.map(resource => resource.key)).toEqual(['document:trashed']);
            expect(restored.removedKeys).toEqual([]);
        } finally { index.dispose(); await db.delete(); }
    });

    it('indexes project description', () => {
        const resource = projectToResource({
            id: 'p1',
            name: 'Alpha',
            description: 'project desc match',
            created_at: 1,
            updated_at: 2,
            deleted: false,
            clock: 1,
        } as never);
        expect(resource.content).toContain('project desc match');
    });

    it('pages image metadata, refreshes renamed records, removes trash and stops on abort without reading blobs', async () => {
        const { Or3DB } = await import('~/db/client');
        const db = new Or3DB('palette-images-' + crypto.randomUUID());
        const source = createImagePaletteSource();
        const localContext = { ...context, getDb: async () => db };
        try {
            const images = Array.from({ length: 251 }, (_, index) => ({
                name: 'photo-' + index, hash: 'sha256:' + index.toString(16).padStart(64, '0'),
                clock: 1, created_at: index + 1, updated_at: 1, deleted: false,
                size_bytes: 2048, kind: 'image' as const, mime_type: 'image/png', ref_count: 1,
            }));
            await db.file_meta.bulkPut(images);
            const readAll = vi.spyOn(db.file_meta, 'toArray');
            const readBlob = vi.spyOn(db.file_blobs, 'get');
            const list = await source.load(localContext);
            expect(list).toHaveLength(251);
            expect(new Set(list.map(item => item.key)).size).toBe(251);
            const a = images[0]!.hash;
            const b = images[250]!.hash;
            await db.file_meta.update(a, { name: 'renamed' });
            await db.file_meta.update(b, { deleted: true });
            const delta = await source.loadRecords!(localContext, [a, b, a]);
            expect(delta.resources.map(item => item.title)).toEqual(['renamed']);
            expect(delta.removedKeys).toEqual(['image:' + b]);
            await expect(source.load({ ...localContext, signal: AbortSignal.abort() })).rejects.toMatchObject({ name: 'AbortError' });
            expect(readAll).not.toHaveBeenCalled();
            expect(readBlob).not.toHaveBeenCalled();
        } finally { await db.delete(); }
    });

    it('indexes image metadata without blobs', () => {
        const meta = {
            hash: 'a'.repeat(64),
            name: 'photo.png',
            mime_type: 'image/png',
            kind: 'image',
            size_bytes: 10,
            width: 100,
            height: 50,
            updated_at: 3,
            created_at: 1,
            deleted: false,
            ref_count: 1,
            clock: 1,
        } as never;
        expect(isImageFileMeta(meta)).toBe(true);
        const resource = fileMetaToResource(meta);
        expect(resource.keywords).toContain('photo.png');
        expect(resource.keywords?.some((k) => k.includes('100x50'))).toBe(true);
    });

    it('does not index active SVG metadata as a trusted image', () => {
        expect(isImageFileMeta({
            hash: 'b'.repeat(64),
            name: 'active.svg',
            mime_type: 'image/svg+xml',
            kind: 'file',
            size_bytes: 10,
            updated_at: 3,
            created_at: 1,
            deleted: false,
            ref_count: 1,
            clock: 1,
        } as never)).toBe(false);
    });

    it('keeps legacy raster metadata visible when kind is absent', () => {
        expect(isImageFileMeta({
            hash: 'c'.repeat(64),
            name: 'legacy.png',
            mime_type: 'image/png',
            size_bytes: 10,
            updated_at: 3,
            created_at: 1,
            deleted: false,
            ref_count: 1,
            clock: 1,
        } as never)).toBe(true);
    });

    it('indexes allowed plugin metadata without indexing empty editor markup', () => {
        const resource = postToPluginResource(
            {
                id: 'todo-1',
                title: 'Buy milk',
                content: '{"type":"doc","content":[{"type":"paragraph"}]}',
                postType: 'example-todo',
                meta: JSON.stringify({
                    completed: false,
                    externalId: '001',
                    literal: 'true',
                }),
                created_at: 1,
                updated_at: 2,
                deleted: false,
                clock: 1,
            } as never,
            {
                id: 'todo-source',
                label: 'Todos',
                postType: 'example-todo',
                categoryId: 'todo',
                filterAliases: ['todo'],
                metaKeys: ['completed', 'externalId', 'literal'],
                openTarget: { kind: 'pane-app', appId: 'example-todo' },
            },
            context
        );
        expect(resource.content).toBe('');
        expect(resource.keywords).toContain('completed:false');
        expect(resource.metadata).toEqual({
            completed: false,
            externalId: '001',
            literal: 'true',
        });
        expect(resource.primaryAction.target.kind).toBe('pane-app');
    });

    it('indexes prompt content, tags, and favorite metadata for editing', () => {
        const resource = postToPromptResource({
            id: 'prompt-1',
            title: 'Dungeon master',
            content: JSON.stringify({
                type: 'doc',
                content: [
                    {
                        type: 'paragraph',
                        content: [
                            {
                                type: 'text',
                                text: 'Build an immersive adventure',
                            },
                        ],
                    },
                ],
            }),
            postType: 'prompt',
            meta: JSON.stringify({
                tags: ['Roleplay', 'Writing'],
                favorite: true,
            }),
            created_at: 1,
            updated_at: 2,
            deleted: false,
            clock: 1,
        });

        expect(resource.content).toContain('immersive adventure');
        expect(resource.keywords).toEqual(
            expect.arrayContaining(['Roleplay', 'Writing', 'favorite'])
        );
        expect(resource.metadata).toEqual({
            favorite: true,
            tags: 'Roleplay, Writing',
        });
        expect(resource.primaryAction.target).toEqual({
            kind: 'system-prompt',
            mode: 'edit',
            promptId: 'prompt-1',
        });
    });

    it('does not expose empty TipTap JSON as a prompt subtitle', () => {
        const resource = postToPromptResource({
            id: 'prompt-empty',
            title: 'Empty prompt',
            content: JSON.stringify({ type: 'doc', content: [] }),
            postType: 'prompt',
            meta: '',
            created_at: 1,
            updated_at: 2,
            deleted: false,
            clock: 1,
        });

        expect(resource.content).toBe('');
        expect(resource.subtitle).toBe('System prompt');
    });

    it('fails loudly when a core command host handler is missing', async () => {
        const command = createDefaultCoreCommandSpecs({}).find(
            (entry) => entry.id === 'new-chat'
        );
        await expect(command?.handler()).resolves.toMatchObject({
            ok: false,
            error: { code: 'navigation-failed' },
        });
    });

    it('registers prompt library and new prompt commands', () => {
        const specs = createDefaultCoreCommandSpecs({
            openSystemPrompts: vi.fn(),
            newSystemPrompt: vi.fn(),
        });

        expect(specs.map((entry) => entry.id)).toEqual(
            expect.arrayContaining([
                'open-system-prompts',
                'new-system-prompt',
            ])
        );
    });

    it('includes workspace commands only when workspace tabs are enabled', () => {
        const disabled = createDefaultCoreCommandSpecs({
            isFeatureEnabled: (feature) => feature !== 'workspaceTabs',
        });
        expect(
            disabled.find((entry) => entry.id === 'workspace-new-tab')?.enabled
        ).toBe(false);

        const enabled = createDefaultCoreCommandSpecs({
            isFeatureEnabled: () => true,
            newTab: () => undefined,
        });
        expect(enabled.find((entry) => entry.id === 'workspace-new-tab')).toMatchObject({
            enabled: true,
            label: 'New tab',
        });
    });
});
