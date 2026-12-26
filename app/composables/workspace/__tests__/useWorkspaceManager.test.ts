import { beforeEach, expect, it, vi } from 'vitest';
import { saveBeforeLeavingDocument, useWorkspaceTabTransition, workspaceSwitchWarning } from '../useWorkspaceManager';

const documents = new Map<string, object>();
const capture = vi.fn();
const flush = vi.fn();
const drafts = { isArchiveFull: vi.fn(), saveFailed: { value: false }, flush: vi.fn(), needsUnloadConfirmation: vi.fn() };
vi.mock('~/composables/documents/useDocumentsStore', () => ({ useAllDocumentsState: () => documents, flush }));
vi.mock('~/composables/documents/useDocumentEditorSessions', () => ({
    captureDocumentEditor: capture, ensureDocumentEditorLocalDurability: vi.fn(),
}));
vi.mock('~/composables/core/useWorkspaceTabDrafts', () => ({ useWorkspaceTabDrafts: () => drafts }));
vi.mock('~/core/sync/hook-bridge', () => ({}));
vi.mock('~/composables/auth/useLocalWorkspaceSession', () => ({}));

beforeEach(() => {
    documents.clear();
    vi.clearAllMocks();
});

it.each([{ pendingTitle: 'draft', status: 'error' }, { editorConflicts: new Map([['pane', {}]]) }])(
    'retains the editor on document landing and prevents switching for %j', async state => {
        documents.set('doc', state);
        await expect(saveBeforeLeavingDocument('doc')).rejects.toThrow(/conflicts/i);
        expect(await workspaceSwitchWarning()).toMatch(/retry saving/i);
        expect(capture).toHaveBeenCalledWith('doc');
        expect(flush).toHaveBeenCalledTimes(2);
    }
);

it('directs a full draft archive to cleanup before switching', async () => {
    drafts.saveFailed.value = true;
    drafts.isArchiveFull.mockReturnValueOnce(true);
    expect(await workspaceSwitchWarning()).toMatch(/Settings → Saved drafts/);
    expect(await workspaceSwitchWarning()).toMatch(/browser storage/);
    drafts.saveFailed.value = false;
});

it('checks attachments after flushing pending tab drafts', async () => {
    drafts.needsUnloadConfirmation.mockReturnValueOnce(true);
    expect(await workspaceSwitchWarning()).toMatch(/attachments/i);
    expect(drafts.flush).toHaveBeenCalledOnce();
    expect(await workspaceSwitchWarning()).toBeUndefined();
});

it.each(['false', 'reject'])('unblocks PageShell on current scope %s and permits retry', async outcome => {
    const { transitioning, run } = useWorkspaceTabTransition();
    const failed = vi.fn();
    const restored = vi.fn();
    await run(async () => {
        if (outcome === 'reject') throw new Error('offline');
        return false;
    }, restored, failed);
    expect(transitioning.value).toBe(false);
    expect(failed).toHaveBeenCalledOnce();
    await run(async () => true, restored, failed);
    expect(restored).toHaveBeenCalledOnce();
});

it('ignores a superseded failure while the newest scope is loading', async () => {
    const { transitioning, run } = useWorkspaceTabTransition();
    const failed = vi.fn();
    const latest = Promise.withResolvers<boolean>();
    const first = run(async () => false, vi.fn(), failed);
    const second = run(() => latest.promise, vi.fn(), failed);
    await first;
    expect(transitioning.value).toBe(true);
    expect(failed).not.toHaveBeenCalled();
    latest.resolve(true);
    await second;
    expect(transitioning.value).toBe(false);
});
