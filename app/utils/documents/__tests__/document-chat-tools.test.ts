import 'fake-indexeddb/auto';
import Dexie from 'dexie';
import { Blob as NodeBlob } from 'node:buffer';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useToolRegistry } from '~/utils/chat/tool-registry';
import { registerDocumentEditorSession } from '~/composables/documents/useDocumentEditorSessions';
import { setWorkspaceTabPaletteProvider } from '~/core/search/command-palette/sources/workspace-tab-source';
import { evictWorkspaceDb, getDb, setActiveWorkspaceDb, Or3DB } from '~/db/client';
import { flush, loadDocument, setDocumentContent, useDocumentState } from '~/composables/documents/useDocumentsStore';
import { getDocumentInDb } from '~/db/documents';
import { setKvByName } from '~/db/kv';
import { chatToolPreferenceKey } from '~/utils/chat/tool-preferences';
import { createHookEngine } from '~/core/hooks/hooks';
import { createTypedHookEngine } from '~/core/hooks/typed-hooks';
import { setHookEngine, useHooks } from '~/core/hooks/useHooks';
import { registerDocumentChatTools } from '../document-chat-tools';
import { registerWorkspaceChatTools } from '~/utils/chat/workspace-chat-tools';
import { testRuntimeConfig } from '~~/tests/setup';
import { workspaceRevision } from '~/utils/chat/workspace-items';

const disposers: Array<() => void> = [];
let originalSsrAuth: boolean;
beforeEach(async () => {
    vi.stubGlobal('Blob', NodeBlob);
    originalSsrAuth = testRuntimeConfig.value.public.ssrAuthEnabled;
    testRuntimeConfig.value.public.ssrAuthEnabled = false;
    setHookEngine(createTypedHookEngine(createHookEngine()));
    await setActiveWorkspaceDb('workspace-a').open();
    await getDb().threads.put({ id: 'thread-a', title: 'Tool origin', project_id: null,
        created_at: 1, updated_at: 1, deleted: false, clock: 0, forked: false, status: 'active', pinned: false });
    await setKvByName(chatToolPreferenceKey('thread-a'), JSON.stringify({ enabled: true, tools: {} }), getDb());
});
afterEach(async () => {
    testRuntimeConfig.value.public.ssrAuthEnabled = originalSsrAuth;
    while (disposers.length) disposers.pop()?.();
    const name = getDb().name;
    setActiveWorkspaceDb(null);
    evictWorkspaceDb('workspace-a');
    await Dexie.delete(name);
    setHookEngine(null);
    vi.unstubAllGlobals();
});

describe('chat document tools', () => {
    it('finds and reads project members through the registered tools while keeping other sources out', async () => {
        const { registerThreadChatTools } = await import('~/utils/chat/thread-chat-tools');
        const { registerPaletteSource } = await import('~/core/search/command-palette/registry');
        const { createDocumentPaletteSource } = await import('~/core/search/command-palette/sources/document-source');
        const { createChatPaletteSource } = await import('~/core/search/command-palette/sources/chat-source');
        const { useCommandPalette, disposeCommandPalette } = await import('~/composables/search/useCommandPalette');
        const { saveProjectSettings } = await import('~/db/project-workspace');
        const { captureWorkspaceOperation } = await import('~/utils/chat/workspace-access');
        const { defaultProjectSettings } = await import('~~/shared/projects/workspace');
        const doc = registerPaletteSource(createDocumentPaletteSource());
        const chat = registerPaletteSource(createChatPaletteSource());
        disposers.push(() => { disposeCommandPalette(); doc.dispose(); chat.dispose(); });
        disposers.push(registerWorkspaceChatTools(), registerDocumentChatTools(), registerThreadChatTools());
        const db = getDb();
        const row = { created_at: 1, updated_at: 1, deleted: false, clock: 1 };
        await db.projects.bulkPut([
            { ...row, id: 'book', name: 'Book', data: [{ kind: 'doc', id: 'member-doc' }] },
            { ...row, id: 'other', name: 'Other', data: [{ kind: 'doc', id: 'other-doc' }] },
        ]);
        await db.posts.bulkPut(['member-doc', 'other-doc'].map(id => ({ ...row, id, title: 'Chapter notes', postType: 'doc',
            content: JSON.stringify({ type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: `Saved text from ${id}` }] }] }),
        })));
        await db.threads.update('thread-a', { project_id: 'book' });
        await db.threads.bulkPut(['member-chat', 'excluded-chat', 'other-chat'].map(id => ({ ...row, id, title: 'Chapter chat',
            status: 'ready', pinned: false, forked: false, project_id: id === 'other-chat' ? 'other' : 'book',
        })));
        await db.messages.put({ ...row, id: 'member-message', thread_id: 'member-chat', role: 'user', index: 1, data: { content: 'Chapter discussion.' } });
        const context = { subject: null, workspaceId: 'workspace-a', threadId: 'thread-a', messageId: null,
            requestId: 'book-request', callId: 'book-call', abortSignal: new AbortController().signal };
        await saveProjectSettings(captureWorkspaceOperation(context), 'book',
            { ...defaultProjectSettings(), excluded_chat_ids: ['excluded-chat'] }, null);
        await useCommandPalette().warm();
        const registry = useToolRegistry();
        const execute = (name: string, args: unknown) => registry.executeTool(name, JSON.stringify(args), context);
        const call = async (name: string, args: unknown) => {
            const response = await execute(name, args);
            expect(response.error).toBeUndefined();
            return JSON.parse(response.result!);
        };
        const found = await call('workspace_search', { query: 'Chapter', kinds: ['document', 'chat'] });
        expect(found.results.map((entry: { source: { id: string } }) => entry.source.id).sort()).toEqual(['member-chat', 'member-doc']);
        expect((await call('search_documents', { query: 'Chapter' })).results).toMatchObject([{ documentId: 'member-doc' }]);
        expect((await call('search_threads', { query: 'Chapter' })).results).toMatchObject([{ threadId: 'member-chat' }]);
        expect((await call('workspace_read', { item: { kind: 'document', id: 'member-doc' } })).content).toBe('Saved text from member-doc');
        expect((await call('workspace_read', { item: { kind: 'chat', id: 'member-chat' } })).content).toContain('Chapter discussion.');
        expect((await call('read_thread', { threadId: 'member-chat' })).messages).toEqual([{ role: 'user', content: 'Chapter discussion.' }]);
        expect((await execute('read_thread', { threadId: 'excluded-chat' })).error).toMatch(/outside the permitted project/);
        expect((await execute('read_thread', { threadId: 'other-chat' })).error).toMatch(/outside the permitted project/);
        expect((await execute('workspace_read', { item: { kind: 'document', id: 'other-doc' } })).error).toMatch(/outside the permitted project/);
    });

    // Registered reads must page the admitted extraction, never binary upload
    // offsets, and reject an old cursor after its extraction revision changes.
    // Existing document paging does not exercise file bytes or project bindings.
    it('pages project extraction bytes and refuses replaced extraction cursors', async () => {
        const { createOrRefFile } = await import('~/db/files');
        const { catalogWorkspaceFile } = await import('~/db/workspace-files');
        const { captureWorkspaceOperation } = await import('~/utils/chat/workspace-access');
        const { saveProjectSource } = await import('~/db/project-workspace');
        const context = { subject: null, workspaceId: 'workspace-a', threadId: 'thread-a', messageId: null,
            callId: 'extraction-read', requestId: 'extraction-request', abortSignal: new AbortController().signal };
        const scope = captureWorkspaceOperation(context);
        const original = await createOrRefFile(new Blob([new Uint8Array([0, 255, 0, 255])]), 'report.pdf');
        const text = 'Launch evidence 🌟 café.\n'.repeat(300) + 'FINAL EXTRACTION PASSAGE';
        const extraction = await createOrRefFile(new Blob([text]), 'report.extracted.txt');
        const saved = await catalogWorkspaceFile(scope, original.hash, { text: { text: text.slice(0, 3000), coverage: 'prefix', indexed_bytes: new TextEncoder().encode(text.slice(0, 3000)).length } });
        await getDb().projects.put({ id: 'extraction-project', name: 'Evidence', data: [], clock: 0, created_at: 1, updated_at: 1, deleted: false });
        await getDb().threads.update('thread-a', { project_id: 'extraction-project' });
        const binding = await saveProjectSource(scope, 'extraction-project', { item_id: saved.post.id, kind: 'file', title: 'Report', mode: 'relevant', current_revision_id: 'extracted-v1',
            revisions: [{ id: 'extracted-v1', original_hash: original.hash, text_hash: extraction.hash, created_at: 1, status: 'ready', coverage: 'full' }] });
        disposers.push(registerWorkspaceChatTools());
        const registry = useToolRegistry();
        const definition = registry.getTool('workspace_read')!.definition;
        const read = async (continuation?: string) => {
            const result = await registry.executeTool('workspace_read', JSON.stringify({ item: { kind: 'file', id: saved.post.id }, continuation }), context, { definition });
            expect(result.error, JSON.stringify(result)).toBeUndefined();
            return JSON.parse(result.result!);
        };
        const first = await read();
        expect(first.continuation).toBeTruthy();
        let combined = first.content;
        let page = first;
        for (let count = 0; page.continuation && count < 20; count++) {
            page = await read(page.continuation);
            combined += page.content;
        }
        expect(page.continuation).toBeNull();
        expect(page.coverage).toBe('complete');
        expect(combined).toBe(text);
        const replacement = await createOrRefFile(new Blob(['New extraction']), 'report.extracted.txt');
        await saveProjectSource(scope, 'extraction-project', { ...binding.value, revisions: [{ ...binding.value.revisions[0]!, text_hash: replacement.hash }] }, binding.row.id, binding.row.clock);
        const stale = await registry.executeTool('workspace_read', JSON.stringify({ item: { kind: 'file', id: saved.post.id }, continuation: first.continuation }), context, { definition });
        expect(stale.error).toMatch(/changed|revision/i);
    });

    it('searches project-scoped catalog excerpts and hides unavailable or trashed file memberships', async () => {
        const { registerPaletteSource } = await import('~/core/search/command-palette/registry');
        const { createFilePaletteSource } = await import('~/core/search/command-palette/sources/file-source');
        const { useCommandPalette, disposeCommandPalette } = await import('~/composables/search/useCommandPalette');
        const { catalogWorkspaceFile, updateWorkspaceFile } = await import('~/db/workspace-files');
        const { captureWorkspaceOperation } = await import('~/utils/chat/workspace-access');
        const handle = registerPaletteSource(createFilePaletteSource());
        disposers.push(() => { disposeCommandPalette(); handle.dispose(); });
        disposers.push(registerWorkspaceChatTools());
        const context = { subject: null, workspaceId: 'workspace-a', threadId: 'thread-a', messageId: null,
            requestId: 'file-search', callId: 'file-search', abortSignal: new AbortController().signal };
        const scope = captureWorkspaceOperation(context);
        const hash = `sha256:${'a'.repeat(64)}`;
        await getDb().file_meta.put({ hash, name: 'Saffron notes.md', mime_type: 'text/markdown', size_bytes: 100_000,
            kind: 'file', ref_count: 0, deleted: false, clock: 1, created_at: 1, updated_at: 1 });
        const saved = await catalogWorkspaceFile(scope, hash, { text: { text: 'Saffron catalog evidence', coverage: 'prefix', indexed_bytes: 24 } });
        const project = { id: 'file-project', name: 'File project', data: [{ kind: 'file', id: saved.post.id }],
            deleted: false, clock: 1, created_at: 1, updated_at: 1 };
        await getDb().projects.put(project);
        const palette = useCommandPalette(); await palette.warm();
        const registry = useToolRegistry();
        const search = () => registry.executeTool('workspace_search', JSON.stringify({ query: 'saffron', kinds: ['file'], projectId: project.id }),
            context, { definition: registry.getTool('workspace_search')!.definition });
        const result = await search();
        expect(result.error).toBeUndefined();
        expect(JSON.parse(result.result!)).toMatchObject({ partial: true, results: [{ source: { id: saved.post.id }, textCoverage: 'prefix' }] });
        const trashed = await updateWorkspaceFile(scope, saved.post.id, await workspaceRevision(saved.post), { trashed: true });
        await palette.getCoordinator()!.refreshSources(['file']);
        expect(JSON.parse((await search()).result!).results).toEqual([]);
        await updateWorkspaceFile(scope, saved.post.id, await workspaceRevision(trashed), { trashed: false });
        await getDb().file_meta.update(hash, { deleted: true });
        const read = await registry.executeTool('workspace_read', JSON.stringify({ item: { kind: 'project', id: project.id } }),
            context, { definition: registry.getTool('workspace_read')!.definition });
        expect(read.error).toBeUndefined();
        expect(read.result).not.toContain(saved.post.id);
    });

    it('uses the registered native editor schema for custom-node creation and rejects it after removal', async () => {
        const { Node, Editor } = await import('@tiptap/core');
        const { registerEditorNode, unregisterEditorNode } = await import('~/composables/editor/useEditorNodes');
        const { loadDocumentEditorExtensions } = await import('../document-editor-schema');
        registerEditorNode({ id: 'workspace-acceptance-node', extension: Node.create({
            name: 'workspaceAcceptanceNode', group: 'block', content: 'inline*',
            parseHTML: () => [{ tag: 'workspace-acceptance' }],
            renderHTML: () => ['workspace-acceptance', 0],
        }) });
        disposers.push(() => unregisterEditorNode('workspace-acceptance-node'));
        disposers.push(registerWorkspaceChatTools());
        const registry = useToolRegistry();
        const content = { type: 'doc', content: [{ type: 'workspaceAcceptanceNode', content: [{ type: 'text', text: 'Custom native block' }] }] };
        const editor = new Editor({ extensions: await loadDocumentEditorExtensions(), content });
        const context = { subject: null, workspaceId: 'workspace-a', threadId: 'thread-a', messageId: null,
            callId: 'custom-create', requestId: 'custom-create', abortSignal: new AbortController().signal };
        try {
            const result = await registry.executeTool('workspace_create_document', JSON.stringify({ title: 'Custom document', content }),
                context, { definition: registry.getTool('workspace_create_document')!.definition });
            expect(result.error).toBeUndefined();
            const receipt = JSON.parse(result.result!);
            expect(JSON.parse((await getDb().posts.get(receipt.source.id))!.content)).toEqual(editor.getJSON());
            await getDb().messages.put({ id: 'custom-change-message', thread_id: 'thread-a', role: 'assistant',
                data: { content: '' }, created_at: 1, updated_at: 1, deleted: false, clock: 1, index: 0, pending: false });
            const editContext = { ...context, messageId: 'custom-change-message', callId: 'custom-read' };
            const read = await registry.executeTool('workspace_read', JSON.stringify({ item: { kind: 'document', id: receipt.source.id } }),
                editContext, { definition: registry.getTool('workspace_read')!.definition });
            expect(read.error).toBeUndefined();
            const operations = [{ kind: 'replace_block' as const, ref: 'b1', content: [
                { type: 'workspaceAcceptanceNode', content: [{ type: 'text', text: 'Updated custom native block' }] },
            ] }];
            const { buildDocumentAiCandidate, freezeDocumentForAi } = await import('../document-ai-operations');
            const editorCandidate = buildDocumentAiCandidate(editor, freezeDocumentForAi(editor), operations);
            const proposed = await registry.executeTool('workspace_propose_document_edit', JSON.stringify({
                documentId: receipt.source.id, readId: JSON.parse(read.result!).readId, operations,
            }), { ...editContext, callId: 'custom-propose' }, { definition: registry.getTool('workspace_propose_document_edit')!.definition });
            expect(proposed.error).toBeUndefined();
            const { loadWorkspaceDocumentChange, prepareWorkspaceDocumentChange, applyWorkspaceDocumentChange } = await import('~/utils/chat/workspace-document-change');
            const ref = JSON.parse(proposed.result!);
            const loaded = await loadWorkspaceDocumentChange(ref);
            expect(loaded.change.status).toBe('pending');
            if (loaded.change.status !== 'pending') throw new Error('Expected pending custom-node proposal');
            const prepared = await prepareWorkspaceDocumentChange(loaded.scope, loaded.change, loaded.message.thread_id);
            expect(prepared.content).toEqual(editorCandidate);
            await applyWorkspaceDocumentChange(ref);
            expect(JSON.parse((await getDb().posts.get(receipt.source.id))!.content)).toEqual(editorCandidate);
            unregisterEditorNode('workspace-acceptance-node');
            const denied = await registry.executeTool('workspace_create_document', JSON.stringify({ title: 'Unsupported custom document', content }),
                { ...context, callId: 'removed-create' }, { definition: registry.getTool('workspace_create_document')!.definition });
            expect(denied.error).toBeTruthy();
            expect(await getDb().posts.where('title').equals('Unsupported custom document').count()).toBe(0);
        } finally { editor.destroy(); }
    });

    it('preserves native document metadata while excluding logical Trash from ordinary lists and reads', async () => {
        const { updateWorkspaceFile } = await import('~/db/workspace-files');
        const { listDocuments } = await import('~/db/documents');
        const { captureWorkspaceOperation } = await import('~/utils/chat/workspace-access');
        disposers.push(registerWorkspaceChatTools());
        const context = { subject: null, workspaceId: 'workspace-a', threadId: 'thread-a', messageId: null,
            callId: 'trash-document', requestId: 'trash-document', abortSignal: new AbortController().signal };
        const row = { id: 'library-doc', title: 'Library document', postType: 'doc', content: '{"type":"doc","content":[]}',
            meta: '{"plugin-key":"preserve"}', deleted: false, clock: 1, created_at: 1, updated_at: 1 };
        await getDb().posts.put(row);
        const trashed = await updateWorkspaceFile(captureWorkspaceOperation(context), row.id, await workspaceRevision(row), { trashed: true });
        expect(JSON.parse(trashed.meta as string)['plugin-key']).toBe('preserve');
        expect(await listDocuments()).toEqual([]);
        const registry = useToolRegistry();
        const read = await registry.executeTool('workspace_read', JSON.stringify({ item: { kind: 'document', id: row.id } }),
            context, { definition: registry.getTool('workspace_read')!.definition });
        expect(read.error).toMatch(/unavailable/);
        const restored = await updateWorkspaceFile(captureWorkspaceOperation(context), row.id, await workspaceRevision(trashed), { trashed: false });
        expect(restored.id).toBe(row.id);
        expect((await listDocuments()).map(doc => doc.id)).toEqual([row.id]);
    });
    it.each([false, true])('counts image ownership across create, replay, Apply and Undo (project %s)', async associated => {
        disposers.push(registerWorkspaceChatTools());
        const registry = useToolRegistry();
        const db = getDb();
        const hash = `sha256:${'a'.repeat(64)}`;
        await db.file_meta.put({ hash, kind: 'image', name: 'image.png', mime_type: 'image/png', size_bytes: 1, ref_count: 0,
            created_at: 1, updated_at: 1, clock: 1, deleted: false });
        const count = async () => (await db.file_meta.get(hash))?.ref_count;
        await db.messages.put({ id: 'image-message', thread_id: 'thread-a', role: 'assistant', data: { content: '' },
            created_at: 1, updated_at: 1, deleted: false, clock: 1, index: 0, pending: false });
        const context = { subject: null, workspaceId: 'workspace-a', threadId: 'thread-a', messageId: 'image-message',
            requestId: 'image-request', abortSignal: new AbortController().signal };
        const execute = async (name: string, args: unknown) => {
            const result = await registry.executeTool(name, JSON.stringify(args), { ...context, callId: name },
                { definition: registry.getTool(name)!.definition });
            expect(result.error).toBeUndefined();
            return JSON.parse(result.result!);
        };
        const project = { id: 'images', name: 'Images', data: [], created_at: 1, updated_at: 1, deleted: false, clock: 1 };
        const hookTransactions: boolean[] = [];
        if (associated) {
            await db.projects.put(project);
            const { useHooks } = await import('~/core/hooks/useHooks');
            useHooks().addAction('db.posts.upsert:action:before', () => { hookTransactions.push(Boolean(Dexie.currentTransaction)); });
        }
        const input = { ...(associated && { project: { id: project.id, revision: await workspaceRevision(project) } }), title: 'Image', content: { type: 'doc', content: [{ type: 'or3Image', attrs: { hash } }] } };
        const { source } = await execute('workspace_create_document', input);
        await execute('workspace_create_document', input);
        if (associated) expect(hookTransactions).toEqual([false]);
        expect(await count()).toBe(1);
        const { readId } = await execute('workspace_read', { item: { kind: 'document', id: source.id } });
        const ref = await execute('workspace_propose_document_edit', { documentId: source.id, readId, operations: [
            { kind: 'replace_block', ref: 'b1', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Replacement' }] }] },
        ] });
        const changes = await import('~/utils/chat/workspace-document-change');
        await changes.applyWorkspaceDocumentChange(ref);
        expect(await count()).toBe(0);
        await changes.undoWorkspaceDocumentChange(ref);
        expect(await count()).toBe(1);
    });

    async function pendingChange() {
        disposers.push(registerWorkspaceChatTools());
        const registry = useToolRegistry();
        await getDb().posts.put({ id: 'apply-doc', title: 'Apply draft', postType: 'doc',
            content: '{"type":"doc","content":[{"type":"paragraph","content":[{"type":"text","text":"Original apply paragraph"}]}]}',
            meta: '{"unrelated":"retain"}', created_at: 1, updated_at: 1, deleted: false, clock: 1 });
        await getDb().messages.put({ id: 'apply-message', thread_id: 'thread-a', role: 'assistant',
            data: { content: 'Model prose cannot mark this saved', unrelated: 'retain' }, created_at: 1,
            updated_at: 1, deleted: false, clock: 1, index: 0, pending: false });
        const context = { subject: null, workspaceId: 'workspace-a', threadId: 'thread-a', messageId: 'apply-message',
            callId: 'apply-read', requestId: 'apply-request', abortSignal: new AbortController().signal };
        const read = await registry.executeTool('workspace_read', '{"item":{"kind":"document","id":"apply-doc"}}',
            context, { definition: registry.getTool('workspace_read')!.definition });
        expect(read.error).toBeUndefined();
        const proposed = await registry.executeTool('workspace_propose_document_edit', JSON.stringify({
            documentId: 'apply-doc', readId: JSON.parse(read.result!).readId, operations: [
                { kind: 'replace_block', ref: 'b1', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Applied paragraph' }] }] },
            ],
        }), { ...context, callId: 'apply-proposal' }, { definition: registry.getTool('workspace_propose_document_edit')!.definition });
        expect(proposed.error).toBeUndefined();
        return { ref: JSON.parse(proposed.result!), context };
    }
    it('sequences Apply and Undo above another writer in the same millisecond', async () => {
        const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now());
        try {
            const { ref } = await pendingChange();
            const revisions = await import('~/db/document-revisions');
            const changes = await import('~/utils/chat/workspace-document-change');
            const seed = await revisions.prepareDocumentRevision({ documentId: 'apply-doc', title: 'Other tab',
                source: 'auto', content: { type: 'doc', content: [{ type: 'paragraph' }] } });
            const sequence = seed.manifest.sequence! + 1000;
            seed.manifest.sequence = sequence;
            seed.rows.at(-1)!.content = JSON.stringify(seed.manifest);
            await getDb().posts.bulkPut(seed.rows);
            await changes.applyWorkspaceDocumentChange(ref);
            await changes.undoWorkspaceDocumentChange(ref);
            const history = await revisions.listCompleteDocumentRevisions('apply-doc');
            expect(history.map(item => item.manifest.sequence)).toEqual([sequence + 2, sequence + 1, sequence]);
        } finally { clock.mockRestore(); }
    });

    it('prunes chat Apply checkpoints while retaining the checkpoint required by a valid Undo', async () => {
        // Exercise the recent-window/Undo bound independently of daily retention.
        const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.UTC(2026, 10, 3, 12));
        try {
            const { ref } = await pendingChange();
            const revisions = await import('~/db/document-revisions');
            const changes = await import('~/utils/chat/workspace-document-change');
            const seed = async (prefix: string, createdAt: number) => {
                for (let index = 0; index < 24; index++) {
                    const prepared = await revisions.prepareDocumentRevision({ documentId: 'apply-doc', title: prefix + index, source: 'auto',
                        content: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: prefix + index }] }] } });
                    prepared.manifest.createdAt = createdAt + index;
                    prepared.rows.at(-1)!.content = JSON.stringify(prepared.manifest);
                    await getDb().posts.bulkPut(prepared.rows);
                }
            };
            const now = Math.floor(Date.now() / 1000);
            await seed('Old version ', now - 100);
            const applied = await changes.applyWorkspaceDocumentChange(ref);
            expect(await revisions.listCompleteDocumentRevisions('apply-doc')).toHaveLength(20);
            if (applied.status !== 'applied') throw new Error('Apply did not complete');
            await seed('Later automatic version ', now + 100);
            await revisions.pruneDocumentRevisions('apply-doc');
            const retained = await revisions.listCompleteDocumentRevisions('apply-doc');
            expect(retained.some(item => item.manifest.revisionId === applied.beforeRevisionId)).toBe(true);
            expect(retained.length).toBeLessThanOrEqual(21);
            expect((await changes.undoWorkspaceDocumentChange(ref)).status).toBe('undone');
            expect((await getDb().posts.get('apply-doc'))?.content).toContain('Original apply paragraph');
            expect((await revisions.listCompleteDocumentRevisions('apply-doc')).length).toBeLessThanOrEqual(20);
        } finally { clock.mockRestore(); }
    });

    it('commits checkpoint/content/action once across concurrent Apply and guards Undo after later edits', async () => {
        const { ref } = await pendingChange();
        const changes = await import('~/utils/chat/workspace-document-change');
        expect(changes).toHaveProperty('applyWorkspaceDocumentChange');
        const applied = await Promise.all([changes.applyWorkspaceDocumentChange(ref), changes.applyWorkspaceDocumentChange(ref)]);
        expect(applied.every((receipt) => receipt.status === 'applied')).toBe(true);
        const saved = await getDb().posts.get('apply-doc');
        expect(saved?.content).toContain('Applied paragraph');
        expect(saved?.clock).toBe(2);
        expect(saved?.meta).toContain('unrelated');
        expect(await getDb().posts.where('postType').equals('or3:document-revision').count()).toBe(1);
        expect((await getDb().messages.get('apply-message'))?.data).toMatchObject({ unrelated: 'retain' });
        await getDb().posts.update('apply-doc', { content: '{"type":"doc","content":[{"type":"paragraph","content":[{"type":"text","text":"Later user edit"}]}]}', clock: 3 });
        await expect(changes.undoWorkspaceDocumentChange(ref)).rejects.toThrow(/history|later|changed/i);
        expect((await getDb().posts.get('apply-doc'))?.content).toContain('Later user edit');
    });
    it('refuses stale Apply and leaves the changed document intact', async () => {
        const { ref } = await pendingChange();
        await getDb().posts.update('apply-doc', { content: '{"type":"doc","content":[{"type":"paragraph","content":[{"type":"text","text":"Newer user draft"}]}]}', clock: 2 });
        const changes = await import('~/utils/chat/workspace-document-change');
        expect(changes).toHaveProperty('applyWorkspaceDocumentChange');
        await expect(changes.applyWorkspaceDocumentChange(ref)).rejects.toThrow(/changed|proposal/i);
        expect((await getDb().posts.get('apply-doc'))?.content).toContain('Newer user draft');
        expect(await getDb().posts.where('postType').equals('or3:document-revision').count()).toBe(0);
    });
    it('retains a second tab draft instead of autosaving it over committed Apply', async () => {
        const { ref } = await pendingChange();
        const otherTab = new Or3DB(getDb().name);
        try {
            await otherTab.open();
            await loadDocument('apply-doc', otherTab);
            const oldDraft = { type: 'doc' as const, content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Second tab pending draft' }] }] };
            setDocumentContent('apply-doc', oldDraft, otherTab);
            const { applyWorkspaceDocumentChange } = await import('~/utils/chat/workspace-document-change');
            expect((await applyWorkspaceDocumentChange(ref)).status).toBe('applied');
            await flush('apply-doc', otherTab);
            expect((await getDb().posts.get('apply-doc'))?.content).toContain('Applied paragraph');
            expect(useDocumentState('apply-doc', otherTab)).toMatchObject({ status: 'error', pendingContent: oldDraft });
        } finally {
            // Dispose only this synthetic unsaved draft after proving it survived the failed save.
            const state = useDocumentState('apply-doc', otherTab);
            state.pendingContent = undefined; state.pendingTitle = undefined;
            otherTab.close();
        }
    });
    it('rolls back content and checkpoint on receipt-write failure, then permits a recoverable retry and Undo', async () => {
        const { ref } = await pendingChange();
        const changes = await import('~/utils/chat/workspace-document-change');
        expect(changes).toHaveProperty('applyWorkspaceDocumentChange');
        const realPut = getDb().messages.put.bind(getDb().messages);
        const put = vi.spyOn(getDb().messages, 'put').mockImplementationOnce(() => { throw new Error('Injected durable receipt failure'); });
        try {
            await expect(changes.applyWorkspaceDocumentChange(ref)).rejects.toThrow(/receipt failure/i);
            expect((await getDb().posts.get('apply-doc'))?.content).toContain('Original apply paragraph');
            expect(await getDb().posts.where('postType').equals('or3:document-revision').count()).toBe(0);
        } finally { put.mockImplementation(realPut); put.mockRestore(); }
        expect((await changes.applyWorkspaceDocumentChange(ref)).status).toBe('applied');
        expect((await changes.undoWorkspaceDocumentChange(ref)).status).toBe('undone');
        expect((await getDb().posts.get('apply-doc'))?.content).toContain('Original apply paragraph');
    });
    it('stages a durable document proposal from exposed read blocks without saving the candidate', async () => {
        disposers.push(registerWorkspaceChatTools());
        const registry = useToolRegistry();
        await getDb().posts.put({ id: 'proposal-doc', title: 'Review draft', postType: 'doc',
            content: '{"type":"doc","content":[{"type":"paragraph","content":[{"type":"text","text":"Original paragraph"}]}]}',
            created_at: 1, updated_at: 1, deleted: false, clock: 1 });
        await getDb().messages.put({ id: 'assistant-a', thread_id: 'thread-a', role: 'assistant', data: { content: '' },
            created_at: 1, updated_at: 1, deleted: false, clock: 1, index: 0, pending: false });
        const context = { subject: null, workspaceId: 'workspace-a', threadId: 'thread-a',
            messageId: 'assistant-a', callId: 'read-for-proposal', requestId: 'proposal-request',
            abortSignal: new AbortController().signal };
        const propose = registry.getTool('workspace_propose_document_edit');
        expect(propose, 'normal chat advertises one reviewable edit tool').toBeDefined();
        const readTool = registry.getTool('workspace_read')!;
        const read = await registry.executeTool('workspace_read', '{"item":{"kind":"document","id":"proposal-doc"}}',
            context, { definition: readTool.definition });
        expect(read.error).toBeUndefined();
        const receipt = JSON.parse(read.result!);
        expect(receipt.readId).toEqual(expect.any(String));
        expect(receipt.blocks).toEqual(expect.arrayContaining([expect.objectContaining({ ref: 'b1', text: 'Original paragraph' })]));
        const staged = await registry.executeTool('workspace_propose_document_edit', JSON.stringify({
            documentId: 'proposal-doc', readId: receipt.readId, operations: [{ kind: 'replace_block', ref: 'b1', content: [
                { type: 'paragraph', content: [{ type: 'text', text: 'Proposed paragraph' }] },
            ] }],
        }), { ...context, callId: 'proposal-call' }, { definition: propose!.definition });
        expect(staged.error).toBeUndefined();
        expect(JSON.parse(staged.result!)).toMatchObject({ status: 'pending_review', documentId: 'proposal-doc' });
        expect((await getDb().posts.get('proposal-doc'))?.content).toContain('Original paragraph');
        expect((await getDb().posts.get('proposal-doc'))?.content).not.toContain('Proposed paragraph');
        expect(JSON.stringify((await getDb().messages.get('assistant-a'))?.data)).toContain('pending');
        const forged = await registry.executeTool('workspace_propose_document_edit', JSON.stringify({
            documentId: 'proposal-doc', readId: receipt.readId, operations: [{ kind: 'delete_block', ref: 'b99' }],
        }), { ...context, callId: 'forged-proposal' }, { definition: propose!.definition });
        expect(forged.error).toMatch(/exposed|reference/i);
    });
    it('refuses disagreement between live document buffers before flushing either', async () => {
        disposers.push(registerWorkspaceChatTools());
        const flush = vi.fn(async () => undefined);
        for (const [tabId, text] of [['tab-one', 'first draft'], ['tab-two', 'second draft']]) {
            disposers.push(registerDocumentEditorSession({
                documentId: 'conflicted-doc', paneId: tabId, tabId, captureContent: () => undefined,
                ensureLocalDurability: flush, captureViewState: () => ({ version: 1, documentId: 'conflicted-doc', scrollTop: 0 }),
                restoreViewState: async () => undefined,
                getDocumentSnapshot: () => ({ title: 'Draft', content: { type: 'doc', content: [
                    { type: 'paragraph', content: [{ type: 'text', text }] },
                ] } }),
            }));
        }
        const registry = useToolRegistry();
        const tool = registry.getTool('workspace_read')!;
        const result = await registry.executeTool('workspace_read', '{"item":{"kind":"document","id":"conflicted-doc"}}',
            { subject: null, workspaceId: 'workspace-a', threadId: 'thread-a', messageId: null,
                callId: 'conflict-read', requestId: 'conflict-request', abortSignal: new AbortController().signal },
            { definition: tool.definition });
        expect(result.error).toMatch(/reconcile|disagree/i);
        expect(flush).not.toHaveBeenCalled();
    });
    it('rejects source content changed while its revision is being computed', async () => {
        disposers.push(registerWorkspaceChatTools());
        const registry = useToolRegistry();
        await getDb().posts.put({ id: 'changing-doc', title: 'Changing', postType: 'doc',
            content: '{"type":"doc","content":[{"type":"paragraph","content":[{"type":"text","text":"old secret"}]}]}',
            created_at: 1, updated_at: 1, deleted: false, clock: 1 });
        let release!: () => void;
        let entered!: () => void;
        const gate = new Promise<void>((resolve) => { release = resolve; });
        const hashing = new Promise<void>((resolve) => { entered = resolve; });
        const realDigest = crypto.subtle.digest.bind(crypto.subtle);
        const spy = vi.spyOn(crypto.subtle, 'digest').mockImplementationOnce(async (algorithm, bytes) => {
            entered(); await gate; return realDigest(algorithm, bytes);
        });
        try {
            const tool = registry.getTool('workspace_read')!;
            const pending = registry.executeTool('workspace_read', '{"item":{"kind":"document","id":"changing-doc"}}',
                { subject: null, workspaceId: 'workspace-a', threadId: 'thread-a', messageId: null,
                    callId: 'changing-read', requestId: 'changing-request', abortSignal: new AbortController().signal },
                { definition: tool.definition });
            await hashing;
            await getDb().posts.update('changing-doc', { content: '{"type":"doc","content":[]}', clock: 2 });
            release();
            expect((await pending).error).toMatch(/changed/i);
        } finally { release(); spy.mockRestore(); }
    });
    it('keeps actual shared Orama token and fuzzy matches while refusing changed current content', async () => {
        const { registerPaletteSource } = await import('~/core/search/command-palette/registry');
        const { createDocumentPaletteSource } = await import('~/core/search/command-palette/sources/document-source');
        const { useCommandPalette, disposeCommandPalette } = await import('~/composables/search/useCommandPalette');
        const handle = registerPaletteSource(createDocumentPaletteSource());
        disposers.push(() => { disposeCommandPalette(); handle.dispose(); });
        disposers.push(registerWorkspaceChatTools());
        await getDb().posts.put({ id: 'token-match', title: 'Planning', postType: 'doc',
            content: JSON.stringify({ type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'launch budget approved' }] }] }),
            created_at: 1, updated_at: 1, deleted: false, clock: 1 });
        const palette = useCommandPalette(); await palette.warm();
        const coordinator = palette.getCoordinator()!;
        const registry = useToolRegistry();
        const context = { subject: null, workspaceId: 'workspace-a', threadId: 'thread-a', messageId: null,
            requestId: 'token-search', callId: 'token-call', abortSignal: new AbortController().signal };
        for (const query of ['budget launch', 'budjet']) {
            const indexed = await coordinator.searchOnce({ term: query, sourceIds: ['document'], limit: 20 });
            expect(indexed.results.map((result) => result.recordId)).toContain('token-match');
            const reply = await registry.executeTool('workspace_search', JSON.stringify({ query, kinds: ['document'] }),
                context, { definition: registry.getTool('workspace_search')!.definition });
            expect(reply.error).toBeUndefined();
            expect(JSON.parse(reply.result!).results).toEqual([expect.objectContaining({ source: expect.objectContaining({ id: 'token-match' }), excerpt: 'launch budget approved' })]);
        }
        await getDb().posts.update('token-match', { content: JSON.stringify({ type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Removed evidence' }] }] }), clock: 2 });
        const stale = await registry.executeTool('workspace_search', JSON.stringify({ query: 'budget launch', kinds: ['document'] }), context,
            { definition: registry.getTool('workspace_search')!.definition });
        expect(stale.error).toBeUndefined();
        expect(JSON.parse(stale.result!).results).toEqual([]);
        expect(JSON.parse(stale.result!).partial).toBe(true);
        expect(stale.result).not.toContain('launch budget approved');
    });
    it('does not reuse an earlier scored hit after that source and DB refresh while a later source search is delayed', async () => {
        const { registerPaletteSource } = await import('~/core/search/command-palette/registry');
        const { createDocumentPaletteSource } = await import('~/core/search/command-palette/sources/document-source');
        const { createProjectPaletteSource } = await import('~/core/search/command-palette/sources/project-source');
        const { PaletteSourceIndex } = await import('~/core/search/command-palette/source-index');
        const { useCommandPalette, disposeCommandPalette } = await import('~/composables/search/useCommandPalette');
        const doc = registerPaletteSource(createDocumentPaletteSource());
        const project = registerPaletteSource(createProjectPaletteSource());
        disposers.push(() => { disposeCommandPalette(); doc.dispose(); project.dispose(); });
        disposers.push(registerWorkspaceChatTools());
        await getDb().posts.put({ id: 'changing-search', title: 'Planning', postType: 'doc',
            content: JSON.stringify({ type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'launch budget approved' }] }] }),
            created_at: 1, updated_at: 1, deleted: false, clock: 1 });
        const palette = useCommandPalette(); await palette.warm();
        const coordinator = palette.getCoordinator()!;
        let entered!: () => void; let release!: () => void;
        const pending = new Promise<void>((resolve) => { entered = resolve; });
        const gate = new Promise<void>((resolve) => { release = resolve; });
        const realSearch = PaletteSourceIndex.prototype.search;
        const spy = vi.spyOn(PaletteSourceIndex.prototype, 'search').mockImplementation(async function (this: InstanceType<typeof PaletteSourceIndex>, options) {
            if (this.sourceId === 'project') { entered(); await gate; }
            return realSearch.call(this, options);
        });
        const registry = useToolRegistry();
        const request = registry.executeTool('workspace_search', JSON.stringify({ query: 'budget launch', kinds: ['document', 'project'] }),
            { subject: null, workspaceId: 'workspace-a', threadId: 'thread-a', messageId: null,
                requestId: 'refresh-search', callId: 'refresh-call', abortSignal: new AbortController().signal },
            { definition: registry.getTool('workspace_search')!.definition });
        try {
            await pending;
            await getDb().posts.update('changing-search', { content: JSON.stringify({ type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Unrelated replacement' }] }] }), clock: 2 });
            await coordinator.refreshSources(['document']);
            expect((await coordinator.searchSource('document', 'budget launch', 20)).map((hit) => hit.recordId)).not.toContain('changing-search');
            release();
            const reply = await request;
            expect(reply.error).toBeUndefined();
            expect(JSON.parse(reply.result!).results).toEqual([]);
            expect(JSON.parse(reply.result!).partial).toBe(true);
            expect(reply.result).not.toContain('launch budget approved');
            expect(reply.result).not.toContain('Unrelated replacement');
        } finally { release(); await request; spy.mockRestore(); }
    });
    it.each(['legacy reassociation', 'child deletion'])('refuses a paginated project continuation after %s without changing its write revision', async (change) => {
        disposers.push(registerWorkspaceChatTools());
        await getDb().projects.put({ id: 'paged-project', name: 'Paged', description: 'Description '.repeat(2_000),
            data: [{ kind: 'doc', id: 'paged-child' }], deleted: false, created_at: 1, updated_at: 1, clock: 1 });
        await getDb().posts.put({ id: 'paged-child', title: 'Child', postType: 'doc', content: '{"type":"doc","content":[]}',
            deleted: false, created_at: 1, updated_at: 1, clock: 1 });
        await getDb().threads.put({ id: 'paged-legacy', title: 'Legacy', project_id: 'paged-project', status: 'ready',
            deleted: false, pinned: false, forked: false, created_at: 1, updated_at: 1, clock: 1 });
        const registry = useToolRegistry();
        const tool = registry.getTool('workspace_read')!;
        const context = { subject: null, workspaceId: 'workspace-a', threadId: 'thread-a', messageId: null,
            requestId: 'paged-project-read', callId: 'page-one', abortSignal: new AbortController().signal };
        const first = await registry.executeTool('workspace_read', '{"item":{"kind":"project","id":"paged-project"}}', context, { definition: tool.definition });
        expect(first.error).toBeUndefined();
        const receipt = JSON.parse(first.result!);
        expect(receipt.continuation).toEqual(expect.any(String));
        if (change === 'legacy reassociation') await getDb().threads.update('paged-legacy', { project_id: null, clock: 2 });
        else await getDb().posts.update('paged-child', { deleted: true, clock: 2 });
        expect(await workspaceRevision(await getDb().projects.get('paged-project'))).toBe(receipt.source.revision);
        const next = await registry.executeTool('workspace_read', JSON.stringify({ item: { kind: 'project', id: 'paged-project' }, continuation: receipt.continuation }),
            { ...context, callId: 'page-two' }, { definition: tool.definition });
        expect(next.error).toMatch(/changed.*beginning/i);
    });
    it.each(['document', 'project'].flatMap((operation) => ['abort', 'workspace', 'authorization'].map((interruption) => ({ operation, interruption }))))
    ('rolls back $operation creation when $interruption changes during the transaction read', async ({ operation, interruption }) => {
        const sessionModule = await import('~/composables/auth/useSessionContext');
        let session: import('~/core/hooks/hook-types').SessionContext = { authenticated: true, user: { id: 'owner-a' },
            workspace: { id: 'workspace-a', name: 'A' }, role: 'owner', authorizationRevision: 1 };
        if (interruption === 'authorization') {
            testRuntimeConfig.value.public.ssrAuthEnabled = true;
            vi.spyOn(sessionModule, 'getCachedSessionContext').mockImplementation(() => session);
        }
        disposers.push(registerWorkspaceChatTools());
        const db = getDb();
        const controller = new AbortController();
        let interrupted = false;
        const interrupt = () => {
            if (!Dexie.currentTransaction || interrupted) return;
            interrupted = true;
            if (interruption === 'abort') controller.abort();
            else if (interruption === 'workspace') setActiveWorkspaceDb('interrupted-workspace');
            else session = { ...session, role: 'viewer', authorizationRevision: 2 };
        };
        const table = operation === 'document' ? db.posts : db.projects;
        const get = table.get.bind(table);
        const spy = vi.spyOn(table, 'get').mockImplementation((key: Parameters<typeof get>[0]) => get(key).then((row) => {
            interrupt(); return row;
        }));
        try {
            const registry = useToolRegistry();
            const name = operation === 'document' ? 'workspace_create_document' : 'workspace_update_project';
            const reply = await registry.executeTool(name, JSON.stringify(operation === 'document'
                ? { title: 'Never committed', content: { type: 'doc', content: [{ type: 'paragraph' }] } }
                : { operation: 'create', name: 'Never committed' }),
                { subject: interruption === 'authorization' ? 'owner-a' : null, workspaceId: 'workspace-a', threadId: 'thread-a', messageId: null,
                    requestId: `interrupted-${operation}`, callId: interruption, abortSignal: controller.signal },
                { definition: registry.getTool(name)!.definition });
            expect(interrupted).toBe(true);
            expect(reply.error).toMatch(/abort|workspace|access/i);
            spy.mockRestore();
            expect(await db.posts.count()).toBe(0);
            expect(await db.projects.count()).toBe(0);
            expect(await db.pending_ops.count()).toBe(0);
        } finally {
            spy.mockRestore(); vi.restoreAllMocks(); setActiveWorkspaceDb('workspace-a');
            evictWorkspaceDb('interrupted-workspace'); testRuntimeConfig.value.public.ssrAuthEnabled = false;
        }
    });
    it('reads the same visible project membership used by scoped search including legacy pointers', async () => {
        const { registerPaletteSource } = await import('~/core/search/command-palette/registry');
        const { createChatPaletteSource } = await import('~/core/search/command-palette/sources/chat-source');
        const { disposeCommandPalette } = await import('~/composables/search/useCommandPalette');
        const handle = registerPaletteSource(createChatPaletteSource());
        disposers.push(() => { disposeCommandPalette(); handle.dispose(); });
        disposers.push(registerWorkspaceChatTools());
        await getDb().projects.put({ id: 'membership-project', name: 'Members', data: [
            { kind: 'doc', id: 'visible-doc' }, { kind: 'document', id: 'visible-doc' }, { kind: 'doc', id: 'deleted-doc' },
            { kind: 'chat', id: 'foreign-chat' },
        ], created_at: 1, updated_at: 1, deleted: false, clock: 1 });
        for (const [id, deleted] of [['visible-doc', false], ['deleted-doc', true]] as const) {
            await getDb().posts.put({ id, deleted, title: id, postType: 'doc', content: '{"type":"doc","content":[]}', created_at: 1, updated_at: 1, clock: 1 });
        }
        for (const [id, project, deleted] of [['legacy-chat', 'membership-project', false], ['deleted-chat', 'membership-project', true], ['other-project-chat', 'different-project', false]] as const) {
            await getDb().threads.put({ id, title: 'legacy-link', project_id: project, status: 'ready', deleted, pinned: false, forked: false,
                created_at: 1, updated_at: 1, clock: 1 });
        }
        const registry = useToolRegistry();
        const context = { subject: null, workspaceId: 'workspace-a', threadId: 'thread-a', messageId: null,
            requestId: 'membership-read', callId: 'read', abortSignal: new AbortController().signal };
        const read = await registry.executeTool('workspace_read', '{"item":{"kind":"project","id":"membership-project"}}', context,
            { definition: registry.getTool('workspace_read')!.definition });
        expect(read.error).toBeUndefined();
        expect(JSON.parse(JSON.parse(read.result!).content).entries).toEqual([
            { kind: 'document', id: 'visible-doc' }, { kind: 'chat', id: 'legacy-chat' },
        ]);
        const search = await registry.executeTool('workspace_search', '{"query":"legacy-link","projectId":"membership-project","kinds":["chat"]}',
            context, { definition: registry.getTool('workspace_search')!.definition });
        expect(search.error).toBeUndefined();
        expect(JSON.parse(search.result!).results.map((hit: { source: { id: string } }) => hit.source.id)).toEqual(['legacy-chat']);
    });
    it('associates a new document atomically and preserves unknown project entries', async () => {
        disposers.push(registerWorkspaceChatTools());
        const registry = useToolRegistry();
        const project = { id: 'project-a', name: 'Project A', data: [
            { kind: 'plugin-private', id: 'private-record', extra: 'retain' },
        ], created_at: 1, updated_at: 1, deleted: false, clock: 1 };
        await getDb().projects.put(project);
        const context = { subject: null, workspaceId: 'workspace-a', threadId: 'thread-a',
            messageId: null, callId: 'association-call', requestId: 'association-request',
            abortSignal: new AbortController().signal };
        const tool = registry.getTool('workspace_create_document')!;
        const args = { title: 'Associated result', content: { type: 'doc', content: [{ type: 'paragraph' }] },
            project: { id: project.id, revision: await workspaceRevision(project) } };
        const created = await registry.executeTool('workspace_create_document', JSON.stringify(args), context,
            { definition: tool.definition });
        expect(created.error).toBeUndefined();
        const id = JSON.parse(created.result!).source.id;
        expect((await getDb().projects.get(project.id))?.data).toEqual([
            project.data[0], { kind: 'doc', id, name: 'Associated result' },
        ]);
        const readProject = await registry.executeTool('workspace_read', JSON.stringify({ item: { kind: 'project', id: project.id } }),
            context, { definition: registry.getTool('workspace_read')!.definition });
        expect(readProject.error).toBeUndefined();
        expect(readProject.result).not.toContain('private-record');
        expect(readProject.result).not.toContain('plugin-private');
        const savedPosts = await getDb().posts.toArray();
        const stale = await registry.executeTool('workspace_create_document', JSON.stringify(args),
            { ...context, callId: 'stale-association' }, { definition: tool.definition });
        expect(stale.error).toMatch(/changed/i);
        expect(await getDb().posts.toArray()).toEqual(savedPosts);
    });
    it.each(['Project A', '  Project A  '])('replays project creation with name %j without duplicating storage', async (name) => {
        disposers.push(registerWorkspaceChatTools());
        const registry = useToolRegistry();
        const tool = registry.getTool('workspace_update_project')!;
        const context = { subject: null, workspaceId: 'workspace-a', threadId: 'thread-a',
            messageId: null, callId: 'create-project', requestId: 'create-project-request',
            abortSignal: new AbortController().signal };
        const args = JSON.stringify({ operation: 'create', name });
        const first = await registry.executeTool('workspace_update_project', args, context, { definition: tool.definition });
        expect(first.error).toBeUndefined();
        const receipt = JSON.parse(first.result!);
        const replay = await registry.executeTool('workspace_update_project', args, context, { definition: tool.definition });
        expect(replay.error).toBeUndefined();
        expect(JSON.parse(replay.result!)).toMatchObject({ replay: true, source: { id: receipt.source.id } });
        expect(await getDb().projects.count()).toBe(1);
        expect((await getDb().projects.get(receipt.source.id))?.name).toBe('Project A');
    });
    it('round-trips file memberships without coercing them into chats', async () => {
        const { normalizeProjectData } = await import('~/utils/projects/normalizeProjectData');
        expect(normalizeProjectData([{ kind: 'file', id: 'catalog-file', name: 'Notes' }])).toEqual([
            { kind: 'file', id: 'catalog-file', name: 'Notes' },
        ]);
        expect(normalizeProjectData([{ kind: 'plugin-private', id: 'private-record' }])).toEqual([]);
    });
    it('keeps extension memberships when the sidebar saves known project entries', async () => {
        const { useProjectsCrud } = await import('~/composables/projects/useProjectsCrud');
        const extension = { kind: 'plugin-private', id: 'private-record', payload: { retain: true } };
        await getDb().projects.put({ id: 'sidebar-project', name: 'Project', data: [extension, { kind: 'file', id: 'catalog', name: 'Old' }],
            created_at: 1, updated_at: 1, deleted: false, clock: 1 });
        await useProjectsCrud().updateProjectEntries('sidebar-project', [{ kind: 'file', id: 'catalog', name: 'New' }]);
        expect((await getDb().projects.get('sidebar-project'))?.data).toEqual([extension, { kind: 'file', id: 'catalog', name: 'New' }]);
    });
    // Tool-driven moves must share sidebar ownership semantics: adding takes a
    // whole provenance family; removing releases only branches this project owns.
    // Atomic membership writes must retain extension fields and notify after commit.
    it.each([
        ['add_item', 'explicit'], ['remove_item', 'explicit'],
        ['add_item', 'legacy'], ['remove_item', 'legacy'],
    ] as const)('moves a chat family through project tool %s with %s ownership without losing memberships', async (operation, ownership) => {
        const db = getDb();
        const extension = { kind: 'plugin-private', id: 'private-record', payload: { retain: true } };
        const family = [{ id: 'family-root', kind: 'chat', name: 'Root', color: 'blue' },
            { id: 'family-branch', kind: 'chat', name: 'Branch', color: 'green' }];
        const previousOwner = operation === 'add_item' ? 'project-b' : 'project-a';
        const project = { id: 'project-a', name: 'Project A', data: [extension, ...(operation === 'remove_item' ? family : [])],
            clock: 1, created_at: 1, updated_at: 1, deleted: false };
        await db.projects.bulkPut([project,
            { ...project, id: 'project-b', data: operation === 'add_item' ? family : [] },
            { ...project, id: 'project-c', data: [{ id: 'family-elsewhere', kind: 'chat', name: 'Elsewhere', color: 'gold' }] },
        ]);
        for (const [id, title, owner] of [['family-root', 'Root', previousOwner], ['family-branch', 'Branch', previousOwner],
            ['family-elsewhere', 'Elsewhere', 'project-c']] as const) {
            await db.threads.put({ id, title, project_id: ownership === 'legacy' && owner === previousOwner ? null : owner, parent_thread_id: id === 'family-root' ? null : 'family-root',
                status: 'ready', pinned: false, forked: id !== 'family-root', deleted: false,
                clock: 1, created_at: 1, updated_at: 1 });
        }
        const notified: string[] = [];
        const { useHooks } = await import('~/core/hooks/useHooks');
        useHooks().addAction('db.threads.upsert:action:after', ({ entity }) => {
            expect(Dexie.currentTransaction).toBeFalsy();
            notified.push(entity.id);
        });
        disposers.push(registerWorkspaceChatTools());
        const registry = useToolRegistry();
        const result = await registry.executeTool('workspace_update_project', JSON.stringify({ operation,
            projectId: project.id, revision: await workspaceRevision(project), item: { kind: 'chat', id: 'family-root' },
        }), { subject: null, workspaceId: 'workspace-a', threadId: 'thread-a', messageId: null,
            requestId: 'family-project-tool', callId: operation, abortSignal: new AbortController().signal },
        { definition: registry.getTool('workspace_update_project')!.definition });
        expect(result.error).toBeUndefined();
        const expectedOwner = operation === 'add_item' ? 'project-a' : null;
        expect((await db.threads.get('family-root'))?.project_id).toBe(expectedOwner);
        expect((await db.threads.get('family-branch'))?.project_id).toBe(expectedOwner);
        expect((await db.threads.get('family-elsewhere'))?.project_id).toBe(operation === 'add_item' ? 'project-a' : 'project-c');
        expect(notified.sort()).toEqual(operation === 'add_item' ? ['family-branch', 'family-elsewhere', 'family-root']
            : ownership === 'legacy' ? [] : ['family-branch', 'family-root']);
        const entries = (await db.projects.get(project.id))!.data as unknown[];
        expect(entries).toContainEqual(extension);
        if (operation === 'add_item') {
            for (const entry of family) expect(entries).toContainEqual(entry);
            expect(entries).toContainEqual({ id: 'family-elsewhere', kind: 'chat', name: 'Elsewhere', color: 'gold' });
            expect((await db.projects.get('project-b'))?.data).toEqual([]);
            expect((await db.projects.get('project-c'))?.data).toEqual([]);
        } else {
            expect(entries).toEqual([extension]);
            expect((await db.projects.get('project-c'))?.data).toContainEqual({ id: 'family-elsewhere', kind: 'chat', name: 'Elsewhere', color: 'gold' });
        }
    });
    it.each(['document', 'file'] as const)('rolls back membership, placement and references on %s Knowledge failure', async kind => {
        const { updateWorkspaceProject } = await import('~/utils/chat/workspace-projects');
        const { captureWorkspaceOperation } = await import('~/utils/chat/workspace-access');
        const { importWorkspaceFile } = await import('~/db/workspace-files');
        const { readProjectWorkspace } = await import('~/db/project-workspace');
        const { explorerPlacementId, explorerScopeKey } = await import('~~/shared/explorer/records');
        const { explorerKvRow } = await import('~/db/explorer-storage');
        const { PROJECT_POST_TYPES } = await import('~~/shared/projects/workspace');
        const db = getDb();
        const context = { subject: null, workspaceId: 'workspace-a', threadId: 'thread-a', messageId: null,
            callId: 'atomic', requestId: 'request', abortSignal: new AbortController().signal };
        const project = { id: 'atomic', name: 'Project', data: [], created_at: 1, updated_at: 1, deleted: false, clock: 1 };
        await db.projects.put(project);
        const post = kind === 'file' ? (await importWorkspaceFile(captureWorkspaceOperation(context),
            new Blob(['image'], { type: 'image/png' }), 'image.png')).post
            : { id: 'doc', title: 'Title', postType: 'doc', content: '{"type":"doc","content":[]}',
                created_at: 1, updated_at: 1, deleted: false, clock: 1 };
        if (kind === 'document') await db.posts.put(post);
        const change = async (operation: string) => updateWorkspaceProject({ operation, projectId: project.id,
            revision: await workspaceRevision(await db.projects.get(project.id)), item: { kind, id: post.id } }, context);
        const before = await db.file_meta.toArray();
        const failAdd = (_key: unknown, row: { postType: string }) => {
            if (row.postType === PROJECT_POST_TYPES.source) throw new Error('Injected binding failure');
        };
        db.posts.hook('creating', failAdd);
        try { await expect(change('add_item')).rejects.toThrow(/Injected binding failure/); }
        finally { db.posts.hook('creating').unsubscribe(failAdd); }
        expect((await db.projects.get(project.id))?.data).toEqual([]);
        expect(await db.file_meta.toArray()).toEqual(before);
        await change('add_item');
        const bound = await readProjectWorkspace(db, project.id);
        expect(bound.sources).toHaveLength(1);
        const refs = await db.file_meta.toArray();
        if (kind === 'file') expect(refs[0]!.ref_count).toBe(before[0]!.ref_count + 1);
        const scope = { kind: 'project' as const, project_id: project.id };
        const item = { kind, item_id: post.id };
        const placement = explorerKvRow({ id: await explorerPlacementId(scope, item), title: explorerScopeKey(scope),
            postType: 'or3:explorer-placement', content: JSON.stringify({ version: 1, scope, parent_id: null, item }),
            created_at: 1, updated_at: 1, deleted: false, clock: 1 });
        await db.kv.put(placement);
        const failRemove = (_changes: unknown, id: unknown) => {
            if (id === bound.sources[0]!.row.id) throw new Error('Injected removal failure');
        };
        db.posts.hook('updating', failRemove);
        try { await expect(change('remove_item')).rejects.toThrow(/Injected removal failure/); }
        finally { db.posts.hook('updating').unsubscribe(failRemove); }
        expect(await db.projects.get(project.id)).toEqual(bound.project);
        expect(await db.kv.get(placement.id)).toEqual(placement);
        expect(await db.file_meta.toArray()).toEqual(refs);
        expect((await readProjectWorkspace(db, project.id)).sources).toEqual(bound.sources);
        await change('remove_item');
        expect((await readProjectWorkspace(db, project.id)).sources).toHaveLength(0);
        expect((await db.kv.get(placement.id))?.clock).toBe(2);
        if (kind === 'file') expect((await db.file_meta.toArray())[0]!.ref_count).toBe(before[0]!.ref_count);
    });

    it('adds a document to the project Knowledge with the item and removes both together', async () => {
        disposers.push(registerWorkspaceChatTools());
        const registry = useToolRegistry();
        const definition = registry.getTool('workspace_update_project')!.definition;
        const project = { id: 'project-k', name: 'Project K', data: [], created_at: 1, updated_at: 1, deleted: false, clock: 1 };
        await getDb().projects.put(project);
        await getDb().posts.put({ id: 'chapter-1', title: 'Chapter 1', postType: 'doc',
            content: '{"type":"doc","content":[{"type":"paragraph"}]}', created_at: 1, updated_at: 1, deleted: false, clock: 1 });
        const context = { subject: null, workspaceId: 'workspace-a', threadId: 'thread-a',
            messageId: null, callId: 'knowledge-add', requestId: 'knowledge-request', abortSignal: new AbortController().signal };
        const { readProjectWorkspace } = await import('~/db/project-workspace');
        const bound = async () => (await readProjectWorkspace(getDb(), project.id)).sources.some((source) => source.value.item_id === 'chapter-1');

        const { useHooks } = await import('~/core/hooks/useHooks');
        const phases: string[] = [];
        useHooks().addFilter('db.posts.upsert:filter:input', async row => {
            phases.push(Dexie.currentTransaction ? 'inside' : 'filter');
            if (!Dexie.currentTransaction) await getDb().posts.update('unrelated', { title: 'Independent write' });
            return row;
        });
        useHooks().addAction('db.posts.upsert:action:before', () => { phases.push(Dexie.currentTransaction ? 'inside' : 'before'); });
        useHooks().addAction('db.posts.upsert:action:after', () => { phases.push(Dexie.currentTransaction ? 'inside' : 'after'); });
        const added = await registry.executeTool('workspace_update_project', JSON.stringify({
            operation: 'add_item', projectId: project.id, revision: await workspaceRevision(project), item: { kind: 'document', id: 'chapter-1' },
        }), context, { definition });
        expect(added.error).toBeUndefined();
        expect(phases).toEqual(['filter', 'before', 'after']);
        // Project chats read a document only through its Knowledge binding.
        expect(await bound()).toBe(true);

        const current = (await getDb().projects.get(project.id))!;
        const removed = await registry.executeTool('workspace_update_project', JSON.stringify({
            operation: 'remove_item', projectId: project.id, revision: await workspaceRevision(current), item: { kind: 'document', id: 'chapter-1' },
        }), { ...context, callId: 'knowledge-remove' }, { definition });
        expect(removed.error).toBeUndefined();
        // A removed document must stop feeding the project's chats.
        expect(await bound()).toBe(false);
        expect((await getDb().posts.get('chapter-1'))?.deleted).toBe(false);
    });

    it('updates a project by read revision and removes association without deleting its document', async () => {
        disposers.push(registerWorkspaceChatTools());
        const registry = useToolRegistry();
        const project = { id: 'project-a', name: 'Project A', data: [
            { kind: 'plugin-private', id: 'private-record', extra: 'retain' },
            { kind: 'doc', id: 'document-a' },
        ], created_at: 1, updated_at: 1, deleted: false, clock: 1 };
        await getDb().projects.put(project);
        await getDb().posts.put({ id: 'document-a', title: 'Keep me', postType: 'doc',
            content: '{"type":"doc","content":[{"type":"paragraph"}]}', created_at: 1, updated_at: 1, deleted: false, clock: 1 });
        const context = { subject: null, workspaceId: 'workspace-a', threadId: 'thread-a',
            messageId: null, callId: 'project-call', requestId: 'project-request',
            abortSignal: new AbortController().signal };
        const tool = registry.getTool('workspace_update_project');
        expect(tool).toBeDefined();
        const revision = await workspaceRevision(project);
        const result = await registry.executeTool('workspace_update_project', JSON.stringify({
            operation: 'remove_item', projectId: project.id, revision, item: { kind: 'document', id: 'document-a' },
        }), context, { definition: tool!.definition });
        expect(result.error).toBeUndefined();
        expect((await getDb().projects.get(project.id))?.data).toEqual([project.data[0]]);
        expect((await getDb().posts.get('document-a'))?.deleted).toBe(false);
        const stale = await registry.executeTool('workspace_update_project', JSON.stringify({
            operation: 'rename', projectId: project.id, revision, name: 'Stale rename',
        }), { ...context, callId: 'stale-rename' }, { definition: tool!.definition });
        expect(stale.error).toMatch(/changed/i);
        expect((await getDb().projects.get(project.id))?.name).toBe('Project A');
        const renameBase = (await getDb().projects.get(project.id))!;
        const renamed = await registry.executeTool('workspace_update_project', JSON.stringify({
            operation: 'rename', projectId: project.id, revision: await workspaceRevision(renameBase), name: 'Renamed project',
        }), { ...context, callId: 'current-rename' }, { definition: tool!.definition });
        expect(renamed.error).toBeUndefined();
        const descriptionBase = (await getDb().projects.get(project.id))!;
        const described = await registry.executeTool('workspace_update_project', JSON.stringify({
            operation: 'set_description', projectId: project.id, revision: await workspaceRevision(descriptionBase), description: 'Requested project description',
        }), { ...context, callId: 'current-description' }, { definition: tool!.definition });
        expect(described.error).toBeUndefined();
        expect(await getDb().projects.get(project.id)).toMatchObject({ name: 'Renamed project', description: 'Requested project description', data: [project.data[0]] });
        expect((await getDb().posts.get('document-a'))?.deleted).toBe(false);
    });
    it('creates once per host execution and rejects invalid native content without writing', async () => {
        disposers.push(registerWorkspaceChatTools());
        const registry = useToolRegistry();
        const context = {
            subject: null, workspaceId: 'workspace-a', threadId: 'thread-a',
            messageId: null, callId: 'create-call', requestId: 'create-request',
            abortSignal: new AbortController().signal,
        };
        const tool = registry.getTool('workspace_create_document');
        expect(tool, 'normal chat advertises native document creation').toBeDefined();
        const args = JSON.stringify({ title: 'Durable result', content: {
            type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Actual saved result' }] }],
        } });
        const first = await registry.executeTool('workspace_create_document', args, context, { definition: tool!.definition });
        expect(first.error).toBeUndefined();
        const receipt = JSON.parse(first.result!);
        const replay = await registry.executeTool('workspace_create_document', args, context, { definition: tool!.definition });
        expect(replay.error).toBeUndefined();
        expect(JSON.parse(replay.result!).source.id).toBe(receipt.source.id);
        expect(await getDb().posts.count()).toBe(1);
        expect((await getDb().posts.get(receipt.source.id))?.content).toContain('Actual saved result');
        const invalid = await registry.executeTool('workspace_create_document', JSON.stringify({
            title: 'Invalid', content: { type: 'doc', content: [{ type: 'unknown-node' }] },
        }), { ...context, callId: 'invalid-call' }, { definition: tool!.definition });
        expect(invalid.error).toBeDefined();
        const misplaced = await registry.executeTool('workspace_create_document', JSON.stringify({
            title: 'Lost copy', content: { type: 'doc', content: [{ type: 'paragraph', text: 'Body' }] },
        }), { ...context, callId: 'misplaced-text' }, { definition: tool!.definition });
        expect(misplaced.error).toMatch(/text node/i);
        expect(await getDb().posts.count()).toBe(1);
        const distinct = await registry.executeTool('workspace_create_document', args,
            { ...context, requestId: 'deliberate-new-request' }, { definition: tool!.definition });
        expect(distinct.error).toBeUndefined();
        expect(JSON.parse(distinct.result!).source.id).not.toBe(receipt.source.id);
    });
    it('reads an identified saved document in explicit pages through workspace tools', async () => {
        disposers.push(registerWorkspaceChatTools());
        const registry = useToolRegistry();
        await getDb().posts.put({
            id: 'saved-document', title: 'Saved evidence', postType: 'doc',
            content: JSON.stringify({ type: 'doc', content: [
                { type: 'paragraph', content: [{ type: 'text', text: 'first source paragraph' }] },
                { type: 'paragraph', content: [{ type: 'text', text: 'second source paragraph' }] },
            ] }),
            created_at: 1, updated_at: 1, deleted: false, clock: 7,
        });
        const context = {
            subject: null, workspaceId: 'workspace-a', threadId: 'thread-a',
            messageId: null, callId: 'workspace-read', requestId: 'workspace-request',
            abortSignal: new AbortController().signal,
        };
        const tool = registry.getTool('workspace_read');
        expect(tool, 'normal chat advertises workspace_read').toBeDefined();
        const result = await registry.executeTool('workspace_read', JSON.stringify({
            item: { kind: 'document', id: 'saved-document' },
        }), context, { definition: tool!.definition });
        expect(result.error).toBeUndefined();
        const receipt = JSON.parse(result.result!);
        expect(receipt).toMatchObject({
            version: 1, workspaceId: 'workspace-a',
            source: { kind: 'document', id: 'saved-document', title: 'Saved evidence' },
        });
        expect(receipt.content).toContain('first source paragraph');
        expect(await getDb().posts.get('saved-document')).toMatchObject({ clock: 7 });
        await getDb().posts.update('saved-document', { deleted: true });
        const unavailable = await registry.executeTool('workspace_read', JSON.stringify({
            item: { kind: 'document', id: 'saved-document' },
        }), context, { definition: tool!.definition });
        expect(unavailable.error).toMatch(/unavailable/i);
    });

    it('creates a document with content and duplicates its saved content', async () => {
        disposers.push(registerDocumentChatTools());
        const registry = useToolRegistry();
        const context = {
            subject: null,
            workspaceId: 'workspace-a',
            threadId: 'thread-a',
            messageId: null,
            callId: 'call-a',
            requestId: 'request-a',
            abortSignal: new AbortController().signal,
        };
        const originalId = 'doc-release';
        await getDb().posts.put({ id: originalId, title: 'Release plan', postType: 'doc', content: '{"type":"doc","content":[{"type":"heading","attrs":{"level":1},"content":[{"type":"text","text":"Milestones"}]}]}', created_at: 1, updated_at: 1, clock: 0, deleted: false });
        const original = await getDocumentInDb(getDb(), originalId);
        expect(original).toMatchObject({ title: 'Release plan', deleted: false });
        expect(JSON.stringify(original?.content)).toContain('Milestones');

        const duplicateTool = registry.getTool('duplicate_document')!;
        const duplicated = await registry.executeTool(
            'duplicate_document',
            JSON.stringify({ documentId: originalId }),
            context,
            { definition: duplicateTool.definition },
        );
        expect(duplicated.error).toBeUndefined();
        const copyId = JSON.parse(duplicated.result!).documentId as string;
        expect(copyId).not.toBe(originalId);
        const copy = await getDocumentInDb(getDb(), copyId);
        expect(copy).toMatchObject({ title: 'Release plan (copy)', deleted: false });
        expect(copy?.content).toEqual(original?.content);
    });

    it('refuses to duplicate a deleted source or write after the workspace changes', async () => {
        disposers.push(registerDocumentChatTools());
        const registry = useToolRegistry();
        const context = {
            subject: null,
            workspaceId: 'workspace-a',
            threadId: 'thread-a',
            messageId: null,
            callId: 'call-a',
            requestId: 'request-a',
            abortSignal: new AbortController().signal,
        };
        const duplicateTool = registry.getTool('duplicate_document')!;
        const originalId = 'doc-original';
        await getDb().posts.put({ id: originalId, title: 'Original', postType: 'doc', content: '{"type":"doc","content":[]}', created_at: 1, updated_at: 1, clock: 0, deleted: true });
        const rejected = await registry.executeTool(
            'duplicate_document', JSON.stringify({ documentId: originalId }), context,
            { definition: duplicateTool.definition },
        );
        expect(rejected.error).toMatch(/no longer available/i);
        expect(await getDb().posts.count()).toBe(1);

        const wrongWorkspace = await registry.executeTool(
            'duplicate_document', JSON.stringify({ documentId: originalId }),
            { ...context, workspaceId: 'workspace-b' },
            { definition: duplicateTool.definition },
        );
        expect(wrongWorkspace.error).toMatch(/unavailable|workspace/i);
        expect(await getDb().posts.count()).toBe(1);
    });
    it('targets the open document session and refuses a different workspace', async () => {
        await getDb().posts.put({ id: 'doc-a', title: 'Draft', postType: 'doc', content: '{"type":"doc","content":[]}', created_at: 1, updated_at: 1, clock: 0, deleted: false });
        const executeChatTool = vi.fn(() => '{"readableBlockCount":2}');
        disposers.push(setWorkspaceTabPaletteProvider(() => [
            {
                id: 'tab-doc',
                resource: { kind: 'document', documentId: 'doc-a' },
                cachedTitle: 'Draft',
                createdAt: 1,
                lastActivatedAt: 2,
                ephemeral: false,
            },
        ]));
        disposers.push(registerDocumentEditorSession({
            documentId: 'doc-a',
            paneId: 'pane-doc',
            tabId: 'tab-doc',
            captureContent: () => undefined,
            ensureLocalDurability: async () => undefined,
            captureViewState: () => ({ version: 1, documentId: 'doc-a', scrollTop: 0 }),
            restoreViewState: async () => undefined,
            getChatContext: () => '{"documentBlocks":[]}',
            executeChatTool,
        }));
        disposers.push(registerDocumentChatTools());

        const registry = useToolRegistry();
        const tool = registry.getTool('get_document_outline');
        expect(tool).toBeDefined();
        registry.setEnabled('get_document_outline', true);
        const context = {
            subject: null,
            workspaceId: 'workspace-a',
            threadId: 'thread-a',
            messageId: null,
            callId: 'call-a',
            requestId: 'request-a',
            abortSignal: new AbortController().signal,
        };
        const result = await registry.executeTool(
            'get_document_outline',
            '{"documentId":"doc-a"}',
            context,
            { definition: tool!.definition },
        );
        expect(result.result).toBe('{"readableBlockCount":2}');
        expect(executeChatTool).toHaveBeenCalledWith(
            'get_document_outline',
            '{"documentId":"doc-a"}',
            'request-a',
        );

        const wrongWorkspace = await registry.executeTool(
            'get_document_outline',
            '{"documentId":"doc-a"}',
            { ...context, workspaceId: 'workspace-b' },
            { definition: tool!.definition },
        );
        expect(wrongWorkspace.error).toMatch(/unavailable|workspace/i);
        expect(executeChatTool).toHaveBeenCalledTimes(1);
    });

    it('reads live editor context only while its canonical document is available', async () => {
        await getDb().posts.put({ id: 'doc-a', title: 'Draft', postType: 'doc', content: '{"type":"doc","content":[]}', created_at: 1, updated_at: 1, clock: 0, deleted: false });
        disposers.push(setWorkspaceTabPaletteProvider(() => [
            {
                id: 'tab-doc',
                resource: { kind: 'document', documentId: 'doc-a' },
                cachedTitle: 'Draft',
                createdAt: 1,
                lastActivatedAt: 2,
                ephemeral: false,
            },
        ]));
        disposers.push(registerDocumentEditorSession({
            documentId: 'doc-a',
            paneId: 'pane-doc',
            tabId: 'tab-doc',
            captureContent: () => undefined,
            ensureLocalDurability: async () => undefined,
            captureViewState: () => ({ version: 1, documentId: 'doc-a', scrollTop: 0 }),
            restoreViewState: async () => undefined,
            getChatContext: () => '{"documentBlocks":[{"ref":"b1"}]}',
            executeChatTool: () => '',
        }));
        disposers.push(registerDocumentChatTools());
        const registry = useToolRegistry();
        registry.setEnabled('get_open_pane_context', true);
        const tool = registry.getTool('get_open_pane_context')!;
        const context = {
            subject: null,
            workspaceId: 'workspace-a',
            threadId: 'thread-a',
            messageId: null,
            callId: 'call-a',
            requestId: 'request-a',
            abortSignal: new AbortController().signal,
        };

        const listed = await registry.executeTool(
            'get_open_pane_context', '{}', context, { definition: tool.definition },
        );
        expect(JSON.parse(listed.result!)).toMatchObject({
            tabs: [{ tabId: 'tab-doc', kind: 'document', documentId: 'doc-a' }],
        });
        const read = await registry.executeTool(
            'get_open_pane_context', '{"tabId":"tab-doc"}', context,
            { definition: tool.definition },
        );
        expect(JSON.parse(read.result!)).toMatchObject({
            tabId: 'tab-doc',
            content: '{"documentBlocks":[{"ref":"b1"}]}',
        });
        await getDb().posts.update('doc-a', { meta: JSON.stringify({ 'or3.workspace-item': { version: 1, trashed_at: 1 } }) });
        const trashed = await registry.executeTool('get_open_pane_context', '{"tabId":"tab-doc"}', context, { definition: tool.definition });
        expect(trashed.error).toMatch(/unavailable|available/i);
        const outline = await registry.executeTool('get_document_outline', '{"documentId":"doc-a"}', context,
            { definition: registry.getTool('get_document_outline')!.definition });
        expect(outline.error).toMatch(/unavailable|available/i);
    });

    it('previews the inherited transcript through the open branch’s anchor', async () => {
        const db = getDb();
        const parent = (await db.threads.get('thread-a'))!;
        await db.threads.put({ ...parent, id: 'branch', forked: true, branch_mode: 'reference',
            parent_thread_id: parent.id, anchor_message_id: 'anchor', anchor_index: 2 });
        const row = { thread_id: parent.id, role: 'user' as const, created_at: 1, updated_at: 1, clock: 1, deleted: false };
        await db.messages.bulkPut([
            { ...row, id: 'filtered', index: 0, data: { content: 'Hidden by a plugin' } },
            { ...row, id: 'tool', index: 1, role: 'tool', data: { content: 'Internal result' } },
            { ...row, id: 'anchor', index: 2, data: { content: 'Inherited question' } },
            { ...row, id: 'later', index: 3, data: { content: 'Parent only' } },
        ]);
        useHooks().addFilter('db.messages.byThread:filter:output', rows =>
            Array.isArray(rows) ? rows.filter((item: { id: string }) => item.id !== 'filtered') : rows);
        disposers.push(setWorkspaceTabPaletteProvider(() => [{
            id: 'tab-branch', resource: { kind: 'chat', threadId: 'branch' },
            cachedTitle: 'Branch', createdAt: 1, lastActivatedAt: 1, ephemeral: false,
        }]), registerDocumentChatTools());
        const registry = useToolRegistry();
        registry.setEnabled('get_open_pane_context', true);
        const result = await registry.executeTool('get_open_pane_context', '{"tabId":"tab-branch"}', {
            subject: null, workspaceId: 'workspace-a', threadId: parent.id, messageId: null,
            callId: 'preview', requestId: 'branch-preview', abortSignal: new AbortController().signal,
        });
        expect(result.error).toBeUndefined();
        expect(JSON.parse(result.result!).content).toBe('user: Inherited question');
    });

    it('lists a blank chat and returns that list when tabId is blank or unknown', async () => {
        disposers.push(setWorkspaceTabPaletteProvider(() => [
            {
                id: 'tab-new',
                resource: { kind: 'chat', threadId: null },
                cachedTitle: 'New chat',
                createdAt: 1,
                lastActivatedAt: 2,
                ephemeral: true,
            },
            {
                id: 'tab-doc',
                resource: { kind: 'document', documentId: 'doc-a' },
                cachedTitle: 'Draft',
                createdAt: 1,
                lastActivatedAt: 3,
                ephemeral: false,
            },
            {
                id: 'tab-self',
                resource: { kind: 'chat', threadId: 'thread-a' },
                cachedTitle: 'This chat',
                createdAt: 1,
                lastActivatedAt: 4,
                ephemeral: false,
            },
        ]));
        disposers.push(registerDocumentChatTools());
        const registry = useToolRegistry();
        registry.setEnabled('get_open_pane_context', true);
        const tool = registry.getTool('get_open_pane_context')!;
        const context = {
            subject: null,
            workspaceId: 'workspace-a',
            threadId: 'thread-a',
            messageId: null,
            callId: 'call-a',
            requestId: 'request-a',
            abortSignal: new AbortController().signal,
        };

        const listed = await registry.executeTool(
            'get_open_pane_context', '{"tabId":""}', context, { definition: tool.definition },
        );
        expect(listed.error).toBeUndefined();
        const blank = await registry.executeTool(
            'get_open_pane_context', '{"tabId":" "}', context, { definition: tool.definition },
        );
        expect(blank.error).toBeUndefined();
        expect(JSON.parse(blank.result!)).toEqual(JSON.parse(listed.result!));
        expect(JSON.parse(listed.result!)).toMatchObject({
            total: 3,
            tabs: [
                { tabId: 'tab-new', kind: 'chat', empty: true },
                { tabId: 'tab-doc', kind: 'document', documentId: 'doc-a' },
                { tabId: 'tab-self', kind: 'chat', threadId: 'thread-a', current: true },
            ],
        });
        expect(JSON.parse(listed.result!).tabs[0].threadId).toBeUndefined();

        const missed = await registry.executeTool(
            'get_open_pane_context', '{"tabId":"list"}', context, { definition: tool.definition },
        );
        expect(missed.error).toBeUndefined();
        expect(JSON.parse(missed.result!)).toMatchObject({
            matched: false,
            tabs: [{ tabId: 'tab-new' }, { tabId: 'tab-doc' }, { tabId: 'tab-self' }],
        });

        const emptyChat = await registry.executeTool(
            'get_open_pane_context', '{"tabId":"tab-new"}', context, { definition: tool.definition },
        );
        expect(emptyChat.error).toBeUndefined();
        expect(JSON.parse(emptyChat.result!)).toMatchObject({
            tabId: 'tab-new',
            kind: 'chat',
            empty: true,
            content: 'This chat has no messages yet.',
        });
        expect(JSON.parse(emptyChat.result!).threadId).toBeUndefined();
    });
});
