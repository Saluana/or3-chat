import { describe, it, expect, beforeEach, vi } from 'vitest';
import {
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
        expect(localStorage.getItem(key)).toBeNull();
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
