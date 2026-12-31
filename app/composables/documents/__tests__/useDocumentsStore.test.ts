import { describe, it, expect, beforeEach, vi } from 'vitest';
import {
    discardDocumentDraft,
    loadDocument,
    setDocumentTitle,
    setDocumentContent,
    flush,
    releaseDocument,
    useDocumentState,
    retainDocumentEditor,
    useAllDocumentsState,
} from '../useDocumentsStore';
import * as documentsDb from '~/db/documents';

vi.mock('~/db/documents', () => ({
    createDocumentInDb: vi.fn(),
    updateDocumentInDb: vi.fn(),
    getDocumentInDb: vi.fn(),
}));

vi.mock('#imports', () => ({
    useToast: vi.fn(() => ({
        add: vi.fn(),
    })),
}));

vi.mock('#app', () => ({
    useNuxtApp: vi.fn(() => ({})),
}));

describe('useDocumentsStore - memory leaks', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        vi.useFakeTimers();
    });

    it('nullifies content field when releasing document', async () => {
        const largeContent = {
            type: 'doc' as const,
            content: Array(1000).fill({
                type: 'paragraph',
                content: [{ type: 'text', text: 'Large content' }],
            }),
        };

        const mockDoc = {
            id: 'doc3',
            title: 'Test Doc 3',
            content: largeContent,
            postType: 'document',
            created_at: Date.now(),
            updated_at: Date.now(),
            deleted: false,
        };

        vi.mocked(documentsDb.getDocumentInDb).mockResolvedValue(mockDoc as any);

        await loadDocument('doc3');

        const state = useDocumentState('doc3');
        expect(state.record).toBeDefined();
        expect(state.record?.content).toBeDefined();

        await releaseDocument('doc3', { deleteEntry: false });

        expect(state.record).toBeNull();
    });

    it('does not evict a new editor that opens while the previous owner is saving', async () => {
        const doc = { id: 'release-reopen-race', title: 'Original',
            content: { type: 'doc' as const, content: [] }, created_at: 1, updated_at: 1, deleted: false };
        vi.mocked(documentsDb.getDocumentInDb).mockResolvedValue(doc);
        let finish!: (value: typeof doc) => void;
        vi.mocked(documentsDb.updateDocumentInDb).mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
        const close = retainDocumentEditor(doc.id);
        await loadDocument(doc.id);
        setDocumentTitle(doc.id, 'Saved title');
        const closing = close();
        const closeReopened = retainDocumentEditor(doc.id);
        finish({ ...doc, title: 'Saved title' });
        await closing;
        expect(useAllDocumentsState().get(doc.id)?.record?.title).toBe('Saved title');
        await closeReopened();
        expect(useAllDocumentsState().has(doc.id)).toBe(false);
    });

    it('prevents duplicate saves with concurrent flush calls', async () => {
        const mockDoc = {
            id: 'doc4',
            title: 'Test Doc 4',
            content: { type: 'doc' as const, content: [] },
            postType: 'document',
            created_at: Date.now(),
            updated_at: Date.now(),
            deleted: false,
        };

        vi.mocked(documentsDb.getDocumentInDb).mockResolvedValue(mockDoc as any);
        vi.mocked(documentsDb.updateDocumentInDb).mockResolvedValue(mockDoc as any);

        await loadDocument('doc4');
        setDocumentTitle('doc4', 'New Title');

        // Multiple concurrent flush calls
        await Promise.all([flush('doc4'), flush('doc4'), flush('doc4')]);

        // Should only update once because timer is cleared on first flush
        expect(documentsDb.updateDocumentInDb).toHaveBeenCalledTimes(1);
    });

    it('leaves another tab’s newer draft untouched on a late failure and oversized edit', async () => {
        const id = 'late-save-failure';
        const db = { name: 'shared-recovery' } as import('~/db/client').Or3DB;
        const base = { id, title: 'Base', content: null, created_at: 1, updated_at: 1, deleted: false };
        vi.mocked(documentsDb.getDocumentInDb).mockResolvedValue(base);
        vi.mocked(documentsDb.updateDocumentInDb).mockRejectedValueOnce(new Error('Save failed'));
        await loadDocument(id, db);
        const key = `or3:document:v1:${useDocumentState(id, db).scope}:${id}`;
        setDocumentTitle(id, 'Earlier edit', db);
        const saving = flush(id, db);
        const newer = JSON.stringify({ writer: 'another-tab', title: 'Newer edit' });
        localStorage.setItem(key, newer);
        await saving;
        expect(localStorage.getItem(key)).toBe(newer);
        setDocumentTitle(id, 'x'.repeat(1_000_001), db);
        expect(localStorage.getItem(key)).toBe(newer);
        setDocumentTitle(id, 'My current text', db);
        setDocumentTitle(id, 'x'.repeat(1_000_001), db);
        expect(localStorage.getItem(key)).toBe(newer);
        localStorage.removeItem(key);
        const { discardDocumentDraft } = await import('../useDocumentsStore');
        discardDocumentDraft(id, undefined, db);
    });

    it('does not republish a partial save over a newer draft from another tab', async () => {
        const id = 'partial-save';
        const db = { name: 'shared-recovery' } as import('~/db/client').Or3DB;
        const base = { id, title: 'Original', content: null, created_at: 1, updated_at: 1, deleted: false };
        vi.mocked(documentsDb.getDocumentInDb).mockResolvedValue(base);
        vi.mocked(documentsDb.updateDocumentInDb)
            .mockResolvedValueOnce({ ...base, title: 'First' })
            .mockResolvedValueOnce({ ...base, title: 'Second' });
        await loadDocument(id, db);
        const key = `or3:document:v1:${useDocumentState(id, db).scope}:${id}`;
        setDocumentTitle(id, 'First', db);
        const saving = flush(id, db);
        setDocumentTitle(id, 'Second', db);
        const newer = JSON.stringify({ writer: 'another-tab', title: 'Newer edit' });
        localStorage.setItem(key, newer);
        await saving;
        expect(localStorage.getItem(key)).toBe(newer);
        localStorage.removeItem(key);
    });

    it('does not clear edits staged while a save is in flight', async () => {
        const mockDoc = {
            id: 'doc-generation-race',
            title: 'Original',
            content: { type: 'doc' as const, content: [] },
            created_at: Date.now(),
            updated_at: Date.now(),
            deleted: false,
        };
        let finishFirst!: (value: typeof mockDoc) => void;
        vi.mocked(documentsDb.getDocumentInDb).mockResolvedValue(mockDoc as any);
        vi.mocked(documentsDb.updateDocumentInDb)
            .mockImplementationOnce(() => new Promise((resolve) => { finishFirst = resolve as typeof finishFirst; }))
            .mockResolvedValue(mockDoc as any);

        await loadDocument(mockDoc.id);
        setDocumentTitle(mockDoc.id, 'First');
        const firstFlush = flush(mockDoc.id);
        await vi.waitFor(() => expect(documentsDb.updateDocumentInDb).toHaveBeenCalledTimes(1));
        setDocumentTitle(mockDoc.id, 'Second');
        finishFirst({ ...mockDoc, title: 'First' });
        await firstFlush;

        expect(documentsDb.updateDocumentInDb).toHaveBeenCalledTimes(2);
        expect(documentsDb.updateDocumentInDb).toHaveBeenNthCalledWith(
            2,
            expect.anything(),
            mockDoc.id,
            expect.objectContaining({ title: 'Second' }),
            expect.objectContaining({ title: 'First', content: mockDoc.content })
        );
        expect(useDocumentState(mockDoc.id).pendingTitle).toBeUndefined();
    });

    it('retains a failed generation so a later flush can recover it', async () => {
        const mockDoc = {
            id: 'doc-failed-save',
            title: 'Original',
            content: { type: 'doc' as const, content: [] },
            created_at: Date.now(),
            updated_at: Date.now(),
            deleted: false,
        };
        vi.mocked(documentsDb.getDocumentInDb).mockResolvedValue(mockDoc as any);
        vi.mocked(documentsDb.updateDocumentInDb)
            .mockRejectedValueOnce(new Error('disk unavailable'))
            .mockResolvedValue(mockDoc as any);

        await loadDocument(mockDoc.id);
        setDocumentTitle(mockDoc.id, 'Recovered title');
        await flush(mockDoc.id);
        expect(useDocumentState(mockDoc.id).pendingTitle).toBe('Recovered title');
        expect(useDocumentState(mockDoc.id).status).toBe('error');

        await flush(mockDoc.id);
        expect(documentsDb.updateDocumentInDb).toHaveBeenCalledTimes(2);
        expect(useDocumentState(mockDoc.id).pendingTitle).toBeUndefined();
        expect(useDocumentState(mockDoc.id).status).toBe('saved');
    });

    it('retains failed title and content when release attempts a flush', async () => {
        const doc = { id: 'release-failed-buffer', title: 'Original',
            content: { type: 'doc' as const, content: [] }, created_at: 1, updated_at: 1, deleted: false };
        const content = { type: 'doc' as const, content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Unsaved body' }] }] };
        vi.mocked(documentsDb.getDocumentInDb).mockResolvedValue(doc);
        vi.mocked(documentsDb.updateDocumentInDb).mockRejectedValueOnce(new DOMException('Full', 'QuotaExceededError'));
        await loadDocument(doc.id);
        setDocumentTitle(doc.id, 'Unsaved title');
        setDocumentContent(doc.id, content);
        await releaseDocument(doc.id);
        const state = useDocumentState(doc.id);
        expect(state.record).toEqual(doc);
        expect(state.pendingTitle).toBe('Unsaved title');
        expect(state.pendingContent).toEqual(content);
        expect(state.status).toBe('error');
        vi.mocked(documentsDb.updateDocumentInDb).mockResolvedValue({ ...doc, title: 'Unsaved title', content });
        await flush(doc.id);
        expect(state.status).toBe('saved');
        expect(state.pendingContent).toBeUndefined();
        await releaseDocument(doc.id);
        expect(state.record).toBeNull();
    });

    it('does not replace a dirty conflict baseline with a freshly loaded row', async () => {
        const doc = { id: 'reload-dirty-baseline', title: 'Original',
            content: { type: 'doc' as const, content: [] }, created_at: 1, updated_at: 1, deleted: false };
        vi.mocked(documentsDb.getDocumentInDb).mockResolvedValueOnce(doc).mockResolvedValueOnce({ ...doc, title: 'Other tab' });
        await loadDocument(doc.id);
        setDocumentTitle(doc.id, 'My unsaved title');
        await loadDocument(doc.id);
        expect(useDocumentState(doc.id).record?.title).toBe('Original');
        expect(useDocumentState(doc.id).pendingTitle).toBe('My unsaved title');
        vi.mocked(documentsDb.updateDocumentInDb).mockRejectedValueOnce(new Error('Document changed'));
        await flush(doc.id);
        expect(documentsDb.updateDocumentInDb).toHaveBeenLastCalledWith(expect.anything(), doc.id,
            { title: 'My unsaved title' }, { title: 'Original', content: doc.content });
    });

    it('ignores a stale read completing after a save commits', async () => {
        const doc = { id: 'stale-read-after-save', title: 'Original',
            content: { type: 'doc' as const, content: [] }, created_at: 1, updated_at: 1, deleted: false };
        let finishRead!: (value: typeof doc) => void;
        vi.mocked(documentsDb.getDocumentInDb).mockResolvedValueOnce(doc)
            .mockImplementationOnce(() => new Promise(resolve => { finishRead = resolve; }));
        vi.mocked(documentsDb.updateDocumentInDb).mockResolvedValueOnce({ ...doc, title: 'Committed' });
        await loadDocument(doc.id);
        const read = loadDocument(doc.id);
        setDocumentTitle(doc.id, 'Committed');
        await flush(doc.id);
        finishRead(doc);
        await read;
        expect(useDocumentState(doc.id).record?.title).toBe('Committed');
        expect(useDocumentState(doc.id).status).toBe('saved');
    });
});

describe('useDocumentsStore - type safety', () => {
    beforeEach(() => {
        vi.clearAllMocks();
    });

    it('handles unknown content types safely', async () => {
        const mockDoc = {
            id: 'doc5',
            title: 'Test Doc 5',
            content: { type: 'doc' as const, content: [] },
            postType: 'document',
            created_at: Date.now(),
            updated_at: Date.now(),
            deleted: false,
        };

        vi.mocked(documentsDb.getDocumentInDb).mockResolvedValue(mockDoc as any);
        vi.mocked(documentsDb.updateDocumentInDb).mockResolvedValue(mockDoc as any);

        await loadDocument('doc5');

        // Set content with various types
        setDocumentContent('doc5', { custom: 'data' } as any);
        setDocumentContent('doc5', null);
        setDocumentContent('doc5', null);

        const state = useDocumentState('doc5');
        expect(state.pendingContent).toBeNull();
    });

    it('handles errors gracefully without throwing', async () => {
        vi.mocked(documentsDb.getDocumentInDb).mockRejectedValue(
            new Error('Network error')
        );

        await expect(loadDocument('doc6')).resolves.toBeNull();

        const state = useDocumentState('doc6');
        expect(state.status).toBe('error');
        expect(state.lastError).toBeDefined();
    });

    it('journals live JSON mutations and restores a dropped null write only in its workspace', async () => {
        const id = 'journal-bytes';
        const db = { name: 'journal-bytes-db' } as import('~/db/client').Or3DB;
        const peer = { name: 'journal-peer-db' } as import('~/db/client').Or3DB;
        const { documentDraftKeys, documentRecoveryScope } = await import('~/utils/documents/document-recovery');
        const content = { type: 'doc' as const, content: [{ type: 'text', text: '🦜漢字' }] };
        const base = { id, title: 'Base', content, created_at: 1, updated_at: 1, deleted: false };
        vi.mocked(documentsDb.getDocumentInDb).mockResolvedValue(base);
        await loadDocument(id, db);
        setDocumentContent(id, structuredClone(content), db);
        const state = useDocumentState(id, db);
        state.pendingContent!.content[0]!.text = 'Edited';
        state.record!.content!.content[0]!.text = 'New baseline';
        setDocumentTitle(id, 'Changed', db);
        const key = documentDraftKeys(documentRecoveryScope(db.name), id)[0]!;
        const writer: unknown = JSON.parse(localStorage.getItem(key)!).writer;
        expect(localStorage.getItem(key)).toBe(JSON.stringify({
            writer, baseline: state.record, title: 'Changed', content: state.pendingContent, conflicts: [],
        }));
        setDocumentContent(id, null, db);
        vi.mocked(documentsDb.updateDocumentInDb).mockResolvedValueOnce(undefined);
        await flush(id, db);
        expect(state.status).toBe('error');
        vi.resetModules();
        const store = await import('../useDocumentsStore');
        expect(store.useDocumentState(id, peer).pendingContent).toBeUndefined();
        const restored = store.useDocumentState(id, db);
        expect(restored.pendingContent).toBeNull();
        expect(restored.pendingTitle).toBe('Changed');
        expect(restored.record).toEqual(base);
        store.discardDocumentDraft(id, undefined, db);
        discardDocumentDraft(id, undefined, db);
    });

    it('preserves Vue serialization for plugin refs and accessors', async () => {
        const { ref, isReactive } = await import('vue');
        const id = 'journal-attributes';
        const db = { name: 'journal-attributes-db' } as import('~/db/client').Or3DB;
        const base = { id, title: 'Base', content: null, created_at: 1, updated_at: 1, deleted: false };
        vi.mocked(documentsDb.getDocumentInDb).mockResolvedValue(base);
        await loadDocument(id, db);
        const label = ref('Original');
        const attrs = { label, get observed() { return isReactive(this); } };
        setDocumentContent(id, { type: 'doc', content: [{ type: 'image', attrs }] }, db);
        label.value = 'Updated';
        setDocumentTitle(id, 'Changed', db);
        vi.resetModules();
        const store = await import('../useDocumentsStore');
        expect(store.useDocumentState(id, db).pendingContent?.content[0]?.attrs)
            .toEqual({ label: 'Updated', observed: true });
        store.discardDocumentDraft(id, undefined, db);
        discardDocumentDraft(id, undefined, db);
    });
});

it('journals failed saves and pane conflicts across close and reload without rebasing a stale write', async () => {
    const id = 'journal-reload';
    const db = { name: 'journal-workspace' } as import('~/db/client').Or3DB;
    const content = { type: 'doc' as const, content: [{ type: 'paragraph' }] };
    const base = { id, title: 'Base', content, created_at: 1, updated_at: 1, deleted: false };
    const conflict = { title: 'Other pane', content, baselineTitle: 'Base', baselineContent: content };
    const initial = await import('../useDocumentsStore');
    vi.mocked(documentsDb.getDocumentInDb).mockResolvedValue(base);
    vi.mocked(documentsDb.updateDocumentInDb).mockRejectedValue(new Error('Full'));
    const close = initial.retainDocumentEditor(id, db);
    await initial.loadDocument(id, db);
    initial.setDocumentTitle(id, ' Unsaved title ', db);
    initial.setDocumentContent(id, { type: 'doc', content: [] }, db);
    initial.setDocumentEditorConflict(id, 'old-tab', conflict, db);
    await close();
    const unload = new Event('beforeunload', { cancelable: true });
    window.dispatchEvent(unload);
    expect(unload.defaultPrevented).toBe(true);

    vi.resetModules();
    const reloaded = await import('../useDocumentsStore');
    const storage = await import('~/db/documents');
    vi.mocked(storage.getDocumentInDb).mockResolvedValue({ ...base, title: 'Remote' });
    await reloaded.loadDocument(id, db);
    const state = reloaded.useDocumentState(id, db);
    expect(state.status).toBe('error');
    expect(state.pendingTitle).toBe(' Unsaved title ');
    expect(state.pendingContent).toEqual({ type: 'doc', content: [] });
    expect(state.editorConflicts?.get('old-tab')).toEqual(conflict);
    vi.mocked(storage.updateDocumentInDb).mockResolvedValue({ ...base, title: 'Saved' });
    await reloaded.flush(id, db);
    expect(storage.updateDocumentInDb).toHaveBeenLastCalledWith(db, id, expect.anything(), { title: 'Base', content });
    vi.resetModules();
    const conflictOnly = await import('../useDocumentsStore');
    const recovered = conflictOnly.useDocumentState(id, db);
    expect(recovered.pendingTitle).toBeUndefined();
    expect(recovered.editorConflicts?.get('old-tab')).toEqual(conflict);
    conflictOnly.discardDocumentDraft(id, 'old-tab', db);
    vi.resetModules();
    expect((await import('../useDocumentsStore')).useDocumentState(id, db).editorConflicts).toBeUndefined();
});

it('keeps simultaneous writers separate and recovers only the unacknowledged draft', async () => {
    const id = 'multi-writer';
    const db = { name: 'shared-journal' } as import('~/db/client').Or3DB;
    const base = { id, title: 'Base', content: null, created_at: 1, updated_at: 1, deleted: false };
    const a = await import('../useDocumentsStore');
    vi.mocked((await import('~/db/documents')).getDocumentInDb).mockResolvedValue(base);
    await a.loadDocument(id, db);
    vi.resetModules();
    const b = await import('../useDocumentsStore');
    const storage = await import('~/db/documents');
    vi.mocked(storage.getDocumentInDb).mockResolvedValue(base);
    await b.loadDocument(id, db);
    a.setDocumentTitle(id, 'Tab A', db);
    b.setDocumentTitle(id, 'Tab B', db);
    vi.resetModules();
    const both = (await import('../useDocumentsStore')).useDocumentState(id, db);
    expect([both.pendingTitle, ...Array.from(both.editorConflicts!.values(), d => d.title)].sort()).toEqual(['Tab A', 'Tab B']);
    vi.mocked(storage.updateDocumentInDb).mockResolvedValue({ ...base, title: 'Tab B' });
    await b.flush(id, db);
    vi.resetModules();
    const remaining = (await import('../useDocumentsStore')).useDocumentState(id, db);
    expect(remaining.pendingTitle).toBe('Tab A');
    expect(remaining.editorConflicts).toBeUndefined();
    a.discardDocumentDraft(id, undefined, db);
});

it('cleans an acknowledged legacy recovery journal', async () => {
    const db = { name: 'legacy-journal' } as import('~/db/client').Or3DB;
    const id = 'legacy';
    const { documentRecoveryScope } = await import('~/utils/documents/document-recovery');
    const key = `or3:document:v1:${documentRecoveryScope(db.name)}:${id}`;
    const baseline = { id, title: 'Base', content: null, created_at: 1, updated_at: 1, deleted: false };
    localStorage.setItem(key, JSON.stringify({ baseline, writer: 'legacy', title: 'Restore', conflicts: [] }));
    const store = await import('../useDocumentsStore');
    expect(store.useDocumentState(id, db).pendingTitle).toBe('Restore');
    vi.mocked((await import('~/db/documents')).updateDocumentInDb).mockResolvedValue({ ...baseline, title: 'Restore' });
    await store.flush(id, db);
    expect(localStorage.getItem(key)).toBeNull();
});

it('does not acknowledge a peer edit that replaced the recovered snapshot during save', async () => {
    const db = { name: 'peer-edits' } as import('~/db/client').Or3DB;
    const id = 'shared';
    const { documentDraftKey, documentRecoveryScope } = await import('~/utils/documents/document-recovery');
    const key = documentDraftKey(documentRecoveryScope(db.name), id, 'peer');
    const baseline = { id, title: 'Base', content: null, created_at: 1, updated_at: 1, deleted: false };
    const draft = { baseline, writer: 'peer', title: 'Restore', conflicts: [] };
    localStorage.setItem(key, JSON.stringify(draft));
    const store = await import('../useDocumentsStore');
    expect(store.useDocumentState(id, db).pendingTitle).toBe('Restore');
    const newer = JSON.stringify({ ...draft, title: 'Keep' });
    vi.mocked((await import('~/db/documents')).updateDocumentInDb).mockImplementationOnce(async () => {
        localStorage.setItem(key, newer);
        return { ...baseline, title: 'Restore' };
    });
    await store.flush(id, db);
    expect(localStorage.getItem(key)).toBe(newer);
    localStorage.removeItem(key);
});

it('keeps a recovered title through a content edit and acknowledges it only after save', async () => {
    const db = { name: 'edited-recovery' } as import('~/db/client').Or3DB;
    const id = 'edited';
    const { documentDraftKey, documentRecoveryScope } = await import('~/utils/documents/document-recovery');
    const key = documentDraftKey(documentRecoveryScope(db.name), id, 'peer');
    const baseline = { id, title: 'Base', content: null, created_at: 1, updated_at: 1, deleted: false };
    const raw = JSON.stringify({ baseline, writer: 'peer', title: 'Restore', conflicts: [] });
    localStorage.setItem(key, raw);
    const store = await import('../useDocumentsStore');
    expect(store.useDocumentState(id, db).pendingTitle).toBe('Restore');
    const content = { type: 'doc' as const, content: [{ type: 'paragraph' }] };
    store.setDocumentContent(id, content, db);
    expect(localStorage.getItem(key)).toBe(raw);
    vi.mocked((await import('~/db/documents')).updateDocumentInDb).mockResolvedValue({ ...baseline, title: 'Restore', content });
    await store.flush(id, db);
    expect(localStorage.getItem(key)).toBeNull();
    vi.resetModules();
    const reopened = (await import('../useDocumentsStore')).useDocumentState(id, db);
    expect(reopened.pendingTitle).toBeUndefined();
    expect(reopened.editorConflicts).toBeUndefined();
});

it.each(['save', 'discard'])('restores writer intake exactly once on %s after reload', async action => {
    const db = { name: 'intake-' + action } as import('~/db/client').Or3DB;
    const id = 'images';
    const hash = 'sha256:' + 'a'.repeat(64);
    const base = { id, title: 'Base', content: null, created_at: 1, updated_at: 1, deleted: false };
    const content = { type: 'doc' as const, content: [{ type: 'or3Image', attrs: { hash } }] };
    const writer = await import('../useDocumentsStore');
    vi.mocked((await import('~/db/documents')).getDocumentInDb).mockResolvedValue(base);
    await writer.loadDocument(id, db);
    writer.setDocumentContent(id, content, db);
    writer.registerDocumentIntake(id, hash, db);
    writer.registerDocumentIntake(id, hash, db);
    vi.resetModules();
    const store = await import('../useDocumentsStore');
    const storage = await import('~/db/documents');
    const release = vi.spyOn(await import('~/db/files'), 'changeRefCount').mockResolvedValue(undefined);
    try {
        expect(store.useDocumentState(id, db).pendingContent).toEqual(content);
        if (action === 'save') {
            const update = vi.mocked(storage.updateDocumentInDb).mockResolvedValue({ ...base, content });
            await store.flush(id, db);
            await store.flush(id, db);
            expect(update.mock.calls.at(-1)?.[4]).toEqual(new Map([[hash, 2]]));
            expect(release).not.toHaveBeenCalled();
        } else {
            store.discardDocumentDraft(id, undefined, db);
            store.discardDocumentDraft(id, undefined, db);
            expect(release).toHaveBeenCalledExactlyOnceWith(hash, -2, db);
        }
        vi.resetModules();
        expect((await import('../useDocumentsStore')).useDocumentState(id, db).pendingContent).toBeUndefined();
    } finally { release.mockRestore(); }
});

it('releases only the discarded writer’s intake when two image drafts are recovered', async () => {
    const db = { name: 'peer-intake' } as import('~/db/client').Or3DB;
    const id = 'concurrent-images';
    const { documentDraftKey, documentRecoveryScope } = await import('~/utils/documents/document-recovery');
    const baseline = { id, title: 'Base', content: null, created_at: 1, updated_at: 1, deleted: false };
    const keys = ['a', 'b'].map(writer => {
        const key = documentDraftKey(documentRecoveryScope(db.name), id, writer);
        const hash = 'sha256:' + writer.repeat(64);
        const content = { type: 'doc', content: [{ type: 'or3Image', attrs: { hash } }] };
        localStorage.setItem(key, JSON.stringify({ baseline, writer, content, conflicts: [], provisionalRefs: { [hash]: 1 } }));
        return key;
    });
    const store = await import('../useDocumentsStore');
    const release = vi.spyOn(await import('~/db/files'), 'changeRefCount').mockResolvedValue(undefined);
    try {
        const state = store.useDocumentState(id, db);
        expect(state.editorConflicts?.size).toBe(1);
        store.discardDocumentDraft(id, keys[1], db);
        expect(release).toHaveBeenCalledExactlyOnceWith('sha256:' + 'b'.repeat(64), -1, db);
        expect(localStorage.getItem(keys[1]!)).toBeNull();
        expect(localStorage.getItem(keys[0]!)).not.toBeNull();
        store.discardDocumentDraft(id, undefined, db);
        expect(release).toHaveBeenLastCalledWith('sha256:' + 'a'.repeat(64), -1, db);
    } finally {
        for (const key of keys) localStorage.removeItem(key);
        release.mockRestore();
    }
});

it('keeps a newer draft after a copy commits and retries a failed write for that draft', async () => {
    const store = await import('../useDocumentsStore');
    const db = { name: 'copy-edit' } as import('~/db/client').Or3DB;
    const id = 'edit-during-copy';
    const content = { type: 'doc' as const, content: [] };
    const base = { id, title: 'Base', content, created_at: 1, updated_at: 1, deleted: false };
    const get = vi.mocked(documentsDb.getDocumentInDb).mockResolvedValue(base);
    const create = vi.mocked(documentsDb.createDocumentInDb).mockClear();
    await store.loadDocument(id, db);
    store.setDocumentTitle(id, 'First', db);
    const recover = (title: string) => store.saveDocumentRecoveryCopy(id, { title, content }, { isCurrent: () => true }, db);
    create.mockResolvedValueOnce({ ...base, id: 'first' });
    get.mockImplementationOnce(async () => {
        store.setDocumentTitle(id, 'Second', db);
        return base;
    });
    await expect(recover('First')).rejects.toThrow('Newer edits');
    create.mockRejectedValueOnce(new Error('Write failed'));
    await expect(recover('Second')).rejects.toThrow('Write failed');
    expect(store.useDocumentState(id, db).pendingTitle).toBe('Second');
    create.mockResolvedValueOnce({ ...base, id: 'second' });
    await expect(recover('Second')).resolves.toMatchObject({ id: 'second' });
    expect(create).toHaveBeenCalledTimes(3);
    expect(store.useDocumentState(id, db).pendingTitle).toBeUndefined();
});

it.each(['identical', 'changed'] as const)('checks the contents of a concurrent %s refresh during pane recovery', async mode => {
    const store = await import('../useDocumentsStore');
    const db = { name: 'copy-refresh-' + mode } as import('~/db/client').Or3DB;
    const id = 'refresh-' + mode;
    const content = { type: 'doc' as const, content: [] };
    const base = { id, title: 'Base', content, created_at: 1, updated_at: 1, deleted: false };
    const copy = { ...base, id: 'copy', title: 'Local (recovered copy)' };
    const draft = { title: 'Local', content };
    const get = vi.mocked(documentsDb.getDocumentInDb).mockResolvedValueOnce(base);
    const create = vi.mocked(documentsDb.createDocumentInDb).mockClear().mockResolvedValueOnce(copy);
    await store.loadDocument(id, db);
    store.setDocumentEditorConflict(id, 'tab', { ...draft, baselineTitle: base.title, baselineContent: content }, db);
    get.mockImplementationOnce(async () => {
        get.mockResolvedValueOnce({ ...base, content: { ...content }, title: mode === 'changed' ? 'Peer title' : 'Base' });
        await store.refreshDocument(id, db);
        return base;
    });
    const result = store.saveDocumentRecoveryCopy(id, draft, { conflictOwner: 'tab', isCurrent: () => true }, db);
    const state = store.useDocumentState(id, db);
    if (mode === 'changed') {
        await expect(result).rejects.toThrow('Newer edits');
        expect(state.record?.title).toBe('Peer title');
        expect(state.editorConflicts?.has('tab')).toBe(true);
        store.setDocumentEditorConflict(id, 'tab', undefined, db);
    } else {
        await expect(result).resolves.toEqual(copy);
        expect(state.editorConflicts?.has('tab')).toBe(false);
    }
    expect(create).toHaveBeenCalledOnce();
});

it('transfers peer image intake once and keeps the journal until a current reload succeeds', async () => {
    const store = await import('../useDocumentsStore');
    const db = { name: 'copy-peer' } as import('~/db/client').Or3DB;
    const id = 'peer-image';
    const { documentDraftKey, documentRecoveryScope } = await import('~/utils/documents/document-recovery');
    const key = documentDraftKey(documentRecoveryScope(db.name), id, 'peer');
    const hash = 'sha256:' + 'c'.repeat(64);
    const content = { type: 'doc' as const, content: [{ type: 'or3Image', attrs: { hash } }] };
    const baseline = { id, title: 'Base', content: null, created_at: 1, updated_at: 1, deleted: false };
    const retained = { baseline, writer: 'peer', content, conflicts: [] };
    const raw = JSON.stringify({ ...retained, provisionalRefs: { [hash]: 1 } });
    const release = vi.spyOn(await import('~/db/files'), 'changeRefCount').mockResolvedValue(undefined);
    localStorage.setItem(key, raw);
    const copy = { ...baseline, id: 'copy', content };
    const create = vi.mocked(documentsDb.createDocumentInDb).mockClear().mockResolvedValueOnce(copy);
    const get = vi.mocked(documentsDb.getDocumentInDb);
    let current = true;
    const recover = () => store.saveDocumentRecoveryCopy(id, { title: 'Base', content }, { isCurrent: () => current }, db);
    get.mockImplementationOnce(async () => { current = false; return baseline; });
    await expect(recover()).rejects.toThrow();
    expect(localStorage.getItem(key)).toBe(JSON.stringify(retained));
    current = true;
    get.mockResolvedValueOnce(baseline).mockRejectedValueOnce(new Error('Copy read failed'));
    await expect(recover()).rejects.toThrow('Copy read failed');
    expect(localStorage.getItem(key)).toBe(JSON.stringify(retained));
    get.mockResolvedValueOnce(baseline).mockResolvedValueOnce(copy);
    await expect(recover()).resolves.toEqual(copy);
    expect(create).toHaveBeenCalledExactlyOnceWith(db, expect.objectContaining({ content }));
    expect(release).toHaveBeenCalledExactlyOnceWith(hash, -1, db);
    release.mockRestore();
    expect(localStorage.getItem(key)).toBeNull();
});

it.each(['shared', 'pane', 'advanced peer', 'new intake'])('retires only matching recovery image claims (%s)', async mode => {
    const store = await import('../useDocumentsStore');
    const db = { name: 'copy-claims' } as import('~/db/client').Or3DB;
    const id = mode;
    const { documentDraftKey, documentRecoveryScope } = await import('~/utils/documents/document-recovery');
    const key = documentDraftKey(documentRecoveryScope(db.name), id, 'peer');
    const hash = 'sha256:' + 'e'.repeat(64);
    const content = { type: 'doc' as const, content: [{ type: 'or3Image', attrs: { hash } }] };
    const baseline = { id, title: 'Base', content, created_at: 1, updated_at: 1, deleted: false };
    const draft = { title: 'Mine', content, baselineTitle: 'Base', baselineContent: content };
    const claim = { provisionalRefs: { [hash]: 2 } };
    const sibling = ['sibling', { ...draft, title: 'Sibling', ...claim }];
    const journal = { writer: 'peer', baseline, content, ...claim, conflicts: [['pane', { ...draft, ...claim }], sibling] };
    localStorage.setItem(key, JSON.stringify(journal));
    const release = vi.spyOn(await import('~/db/files'), 'changeRefCount').mockResolvedValue(undefined);
    const pane = mode === 'pane';
    const state = store.useDocumentState(id, db);
    try {
        vi.mocked(documentsDb.createDocumentInDb).mockImplementationOnce(async () => {
            if (mode === 'advanced peer') localStorage.setItem(key, JSON.stringify({ ...journal, title: 'Later' }));
            if (mode === 'new intake') store.registerDocumentIntake(id, hash, db);
            return { ...baseline, id: 'copy' };
        });
        vi.mocked(documentsDb.getDocumentInDb).mockRejectedValueOnce(new Error('Original unavailable'));
        await expect(store.saveDocumentRecoveryCopy(id, { title: pane ? 'Mine' : 'Base', content },
            { conflictOwner: pane ? 'pane' : undefined, isCurrent: () => true }, db)).rejects.toThrow('Original unavailable');
        if (mode === 'advanced peer') {
            expect(localStorage.getItem(key)).toBe(JSON.stringify({ ...journal, title: 'Later' }));
            expect(release).not.toHaveBeenCalled();
        } else {
            const expected = pane ? { ...journal, conflicts: [['pane', draft], sibling] } : { ...journal, provisionalRefs: undefined };
            expect(localStorage.getItem(key)).toBe(JSON.stringify(expected));
            expect(release).toHaveBeenCalledExactlyOnceWith(hash, -2, db);
        }
        if (mode === 'new intake') expect(state.provisional?.get(hash)).toBe(1);
        expect(state.pendingContent).toEqual(content);
        expect(state.editorConflicts?.get('sibling')?.provisionalRefs).toEqual(claim.provisionalRefs);
    } finally {
        release.mockRestore();
        localStorage.removeItem(key);
    }
});

it.each(['shared', 'pane'])('a live %s writer cannot reclaim an image retired by a recovered copy', async mode => {
    const writer = await import('../useDocumentsStore');
    const db = { name: 'live-copy-' + mode } as import('~/db/client').Or3DB;
    const hash = 'sha256:' + 'a'.repeat(64);
    const id = 'live-copy';
    const content = { type: 'doc' as const, content: [{ type: 'or3Image', attrs: { hash } }] };
    const base = { id, title: 'Base', content, created_at: 1, updated_at: 1, deleted: false };
    const draft = { title: 'Mine', content, baselineTitle: 'Base', baselineContent: content };
    const owner = mode === 'pane' ? 'pane' : undefined;
    vi.mocked(documentsDb.getDocumentInDb).mockResolvedValue(base);
    await writer.loadDocument(id, db);
    if (owner) writer.setDocumentEditorConflict(id, owner, { ...draft, provisionalRefs: { [hash]: 1 } }, db);
    else {
        writer.setDocumentContent(id, content, db);
        writer.registerDocumentIntake(id, hash, db);
    }
    const files = await import('~/db/files');
    const release = vi.spyOn(files, 'changeRefCount').mockResolvedValue(undefined);
    vi.resetModules();
    const peer = await import('../useDocumentsStore');
    const peerFiles = await import('~/db/files');
    const peerRelease = vi.spyOn(peerFiles, 'changeRefCount').mockResolvedValue(undefined);
    try {
        vi.mocked(documentsDb.createDocumentInDb).mockResolvedValueOnce({ ...base, id: 'copy' });
        vi.mocked(documentsDb.getDocumentInDb).mockRejectedValueOnce(new Error('offline'));
        await expect(peer.saveDocumentRecoveryCopy(id, owner ? draft : base,
            { conflictOwner: owner, isCurrent: () => true }, db)).rejects.toThrow('offline');
        expect(peerRelease).toHaveBeenCalledExactlyOnceWith(hash, -1, db);
        if (owner) writer.setDocumentEditorConflict(id, owner, { ...draft, title: 'Next edit' }, db);
        else writer.setDocumentTitle(id, 'Next edit', db);
        writer.discardDocumentDraft(id, owner, db);
        expect(release).not.toHaveBeenCalled();
    } finally {
        release.mockRestore();
        peerRelease.mockRestore();
    }
});

it.each(['same tab', 'different tab', 'advanced peer', 'quota failure', 'quota during adoption', 'advanced before adoption'])(
    'recovers follow-up conflict edits after a second reload (%s)', async mode => {
        const db = { name: 'follow-up' } as import('~/db/client').Or3DB;
        const id = mode;
        const { documentDraftKey, documentRecoveryScope } = await import('~/utils/documents/document-recovery');
        const key = documentDraftKey(documentRecoveryScope(db.name), id, 'peer');
        const content = (text: string) => ({ type: 'doc' as const, content: [
            { type: 'paragraph', content: [{ type: 'text', text }] },
        ] });
        const original = {
            title: 'Local', content: content('Recovered'), baselineTitle: 'Base', baselineContent: content('Base'),
            provisionalRefs: { image: 1 },
        };
        const raw = JSON.stringify({ writer: 'peer', conflicts: [['tab', original]] });
        localStorage.setItem(key, raw);
        vi.resetModules();
        const store = await import('../useDocumentsStore');
        const state = store.useDocumentState(id, db);
        expect(state.editorConflicts?.get('tab')).toEqual(original);
        const owner = mode === 'different tab' || mode.includes('adoption') ? 'new' : 'tab';
        const advanced = raw.replace('Recovered', 'Peer edit');
        const peerAdvanced = mode.startsWith('advanced');
        if (peerAdvanced) localStorage.setItem(key, advanced);
        const blocked = mode.startsWith('quota') ? vi.spyOn(Storage.prototype, 'setItem')
            .mockImplementation(() => { throw new DOMException('Full', 'QuotaExceededError'); }) : undefined;
        const edit = { ...original, provisionalRefs: undefined, content: content('Newest') };
        try {
            if (owner !== 'tab') {
                store.setDocumentEditorConflict(id, owner, state.editorConflicts?.get('tab'), db);
                store.setDocumentEditorConflict(id, 'tab', undefined, db);
            }
            store.setDocumentEditorConflict(id, owner, edit, db);
            expect(state.editorConflicts?.get(owner)?.content).toEqual(edit.content);
            if (blocked) {
                expect(blocked).toHaveBeenCalled();
                expect(localStorage.getItem(key)).toBe(raw);
            }
        } finally {
            blocked?.mockRestore();
        }
        if (blocked) store.setDocumentEditorConflict(id, owner, { ...edit, content: content('Next edit') }, db);
        if (peerAdvanced) expect(localStorage.getItem(key)).toBe(advanced);

        vi.resetModules();
        const reopened = (await import('../useDocumentsStore')).useDocumentState(id, db);
        const drafts = Array.from(reopened.editorConflicts?.values() ?? []);
        expect(drafts).toHaveLength(peerAdvanced ? 2 : 1);
        expect(drafts.filter(draft => draft.provisionalRefs)).toHaveLength(1);
        expect(drafts).toContainEqual({
            ...original, content: content(blocked ? 'Next edit' : 'Newest'),
            provisionalRefs: peerAdvanced ? undefined : original.provisionalRefs,
        });
    },
);

it.each(['late peer', 'blocked acknowledgement', 'advance during write', 'late discard', 'late copy', 'blocked metadata', 'later quota', 'text only'])(
    'keeps one intake owner through repeated conflict captures and reload (%s)', async mode => {
        const db = { name: 'conflict-ownership' } as import('~/db/client').Or3DB;
        const id = mode;
        const hash = 'sha256:' + 'b'.repeat(64);
        const image = mode !== 'text only';
        const baselineContent = { type: 'doc' as const, content: [] };
        const draft = (text: string) => ({
            title: 'Local', baselineTitle: 'Base', baselineContent,
            content: { type: 'doc' as const, content: [
                { type: 'paragraph', content: [{ type: 'text', text }] },
                ...(image ? [{ type: 'or3Image', attrs: { hash } }] : []),
            ] },
        });
        const { documentDraftKeys, documentRecoveryScope } = await import('~/utils/documents/document-recovery');
        const keys = () => documentDraftKeys(documentRecoveryScope(db.name), id).filter(k => localStorage.getItem(k));
        const release = vi.fn().mockResolvedValue(undefined);
        vi.doMock('~/db/files', () => ({ changeRefCount: release }));
        vi.resetModules();
        const peer = await import('../useDocumentsStore');
        peer.setDocumentEditorConflict(id, 'tab', {
            ...draft('Original'), provisionalRefs: image ? { [hash]: 1 } : undefined,
        }, db);
        const peerKey = keys()[0]!;
        vi.resetModules();
        const local = await import('../useDocumentsStore');
        expect(local.useDocumentState(id, db).editorConflicts?.get('tab')?.content).toEqual(draft('Original').content);
        const remove = Storage.prototype.removeItem;
        const write = Storage.prototype.setItem;
        const denied = vi.spyOn(Storage.prototype, 'removeItem').mockImplementation(function (this: Storage, key) {
            if (mode === 'blocked acknowledgement' && key === peerKey) throw new DOMException('Blocked', 'SecurityError');
            remove.call(this, key);
        });
        let advance = mode === 'advance during write';
        const writes = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (this: Storage, key, value) {
            if (mode === 'blocked metadata' && value.includes('First') && value.includes('provisionalRefs'))
                throw new DOMException('Full', 'QuotaExceededError');
            if (mode === 'later quota' && value.includes('Blocked'))
                throw new DOMException('Full', 'QuotaExceededError');
            write.call(this, key, value);
            if (advance) {
                advance = false;
                peer.setDocumentEditorConflict(id, 'tab', draft('Advanced'), db);
            }
        });
        try {
            local.setDocumentEditorConflict(id, 'tab', draft('First'), db);
            if (mode === 'blocked metadata') {
                expect(keys()).toHaveLength(1);
                expect(localStorage.getItem(keys()[0]!)).toContain('First');
            }
            if (mode === 'later quota') local.setDocumentEditorConflict(id, 'tab', draft('Blocked'), db);
            if (mode.startsWith('late')) expect(localStorage.getItem(peerKey)).toBeNull();
            if (mode === 'late peer') peer.setDocumentEditorConflict(id, 'tab', draft('Advanced'), db);
            if (mode === 'late discard') peer.discardDocumentDraft(id, 'tab', db);
            if (mode === 'late copy') {
                const storage = await import('~/db/documents');
                const row = { id, title: 'Base', content: baselineContent, created_at: 1, updated_at: 1, deleted: false };
                vi.mocked(storage.getDocumentInDb).mockResolvedValue(row);
                const create = vi.mocked(storage.createDocumentInDb).mockResolvedValue({ ...row, id: 'copy' });
                await peer.saveDocumentRecoveryCopy(id, draft('Original'), { conflictOwner: 'tab', isCurrent: () => true }, db);
                expect(create.mock.calls.at(-1)?.[3]).toBeUndefined();
            }
            if (mode !== 'advance during write') local.setDocumentEditorConflict(id, 'tab', draft('Newest'), db);
            if (!image) expect(writes).toHaveBeenCalledTimes(2);
            denied.mockRestore();
            writes.mockRestore();
            vi.resetModules();
            const reopened = await import('../useDocumentsStore');
            const conflicts = reopened.useDocumentState(id, db).editorConflicts!;
            const expected = [draft(mode === 'advance during write' ? 'First' : 'Newest')];
            if (mode === 'blocked acknowledgement') expected.push(draft('Original'));
            if (mode === 'late peer' || mode === 'advance during write') expected.push(draft('Advanced'));
            expect(conflicts.size).toBe(expected.length);
            for (const value of expected) expect([...conflicts.values()]).toContainEqual(expect.objectContaining(value));
            expect([...conflicts.values()].filter(d => d.provisionalRefs)).toHaveLength(image ? 1 : 0);
            for (const owner of [...conflicts.keys()]) reopened.discardDocumentDraft(id, owner, db);
            if (image) expect(release).toHaveBeenCalledExactlyOnceWith(hash, -1, db);
            else expect(release).not.toHaveBeenCalled();
            expect(keys()).toHaveLength(0);
        } finally {
            denied.mockRestore();
            writes.mockRestore();
            vi.doUnmock('~/db/files');
            for (const key of keys()) localStorage.removeItem(key);
        }
    },
);
