import { computed, onScopeDispose, ref, watch } from 'vue';
import { getWorkspaceGeneration, getDb, setActiveWorkspaceDb } from '~/db/client';
import { getHookBridge } from '~/core/sync/hook-bridge';
import { useLocalWorkspaceSession } from '~/composables/auth/useLocalWorkspaceSession';
import { shouldClearWorkspaceForNullSession } from './shouldClearWorkspaceForNullSession';

/** Reading the local workspace (including offline access) never switches databases. */
export function useWorkspaceManager() {
    const sessionData = useLocalWorkspaceSession();
    const activeWorkspaceId = computed(() => {
        const session = sessionData.value?.session;
        if (!session?.authenticated || sessionData.value?.appAccessAllowed === false) {
            return null;
        }
        return session.workspace?.id ?? null;
    });

    /** Installed by DB bootstrap, or by direct sync when SSR auth is disabled. */
    function bindWorkspaceDb() {
        return watch(activeWorkspaceId, async (newId, oldId, onCleanup) => {
            if (newId) {
                // Capture startup and offline writes before async transport setup.
                getHookBridge(setActiveWorkspaceDb(newId)).start();
                return;
            }

            const payload = sessionData.value;
            if (payload?.session?.authenticated && payload.appAccessAllowed !== false) {
                // An unsettled provider can briefly omit the workspace. Neither
                // a newer selection nor plugin disposal may be undone by a late check.
                let cancelled = false;
                const isCancelled = () => cancelled;
                onCleanup(() => { cancelled = true; });
                const confirmed = await shouldClearWorkspaceForNullSession(oldId ?? null);
                if (isCancelled() || !confirmed || activeWorkspaceId.value !== null) return;
            }
            setActiveWorkspaceDb(null);
        }, { immediate: true });
    }

    return { activeWorkspaceId, bindWorkspaceDb };
}

const draftCaptures = new Set<() => void>();

export function registerWorkspaceDraftCapture(capture: () => void) {
    draftCaptures.add(capture);
    onScopeDispose(() => draftCaptures.delete(capture));
}

export const documentSaveWarning = 'Resolve any document conflicts and retry saving your edits before leaving.';

export async function saveBeforeLeavingDocument(id: string) {
    const db = getDb();
    const generation = getWorkspaceGeneration();
    const { captureDocumentEditor, ensureDocumentEditorLocalDurability } = await import('~/composables/documents/useDocumentEditorSessions');
    const { flush, useAllDocumentsState } = await import('~/composables/documents/useDocumentsStore');
    const assertCurrent = () => {
        if (generation !== getWorkspaceGeneration() || db !== getDb()) throw new Error(documentSaveWarning);
    };
    assertCurrent();
    await captureDocumentEditor(id);
    assertCurrent();
    await ensureDocumentEditorLocalDurability(id);
    await flush(id, db);
    assertCurrent();
    const state = useAllDocumentsState().get(id);
    // Failed writes retain staged edits. A failed read or a discarded draft
    // can also leave status 'error' without anything left to save.
    if (state?.editorConflicts?.size || state?.pendingTitle !== undefined || state?.pendingContent !== undefined) {
        throw new Error(documentSaveWarning);
    }
}

export async function workspaceSwitchWarning(): Promise<string | undefined> {
    const generation = getWorkspaceGeneration();
    try {
        const { useAllDocumentsState } = await import('~/composables/documents/useDocumentsStore');
        await Promise.all([...useAllDocumentsState().keys()].map(saveBeforeLeavingDocument));
    } catch {
        return documentSaveWarning;
    }
    const draftWarning = 'Your chat drafts could not be saved. Check browser storage and retry saving before switching workspaces.';
    try {
        const { useWorkspaceTabDrafts } = await import('~/composables/core/useWorkspaceTabDrafts');
        for (const capture of draftCaptures) capture();
        const drafts = useWorkspaceTabDrafts();
        await drafts.flush();
        if (drafts.saveFailed.value) {
            return drafts.isArchiveFull()
                ? 'Saved drafts are full. Open chat Settings → Saved drafts, discard an unneeded copy, then retry.'
                : draftWarning;
        }
        if (drafts.needsUnloadConfirmation()) return 'Check pending attachments and retry saving your chat drafts before switching workspaces.';
    } catch {
        return draftWarning;
    }
    if (generation !== getWorkspaceGeneration()) return 'The workspace changed. Review your selection and try again.';
}

export function useWorkspaceTabTransition() {
    const transitioning = ref(false);
    let revision = 0;
    async function run(switchScope: () => Promise<boolean>, restored: () => void, failed: () => void) {
        const token = ++revision;
        transitioning.value = true;
        let switched = false;
        try {
            switched = await switchScope();
        } catch (error) {
            console.error('[workspace-tabs] Scope switch failed', error);
        } finally {
            if (token === revision) transitioning.value = false;
        }
        if (token === revision) (switched ? restored : failed)();
    }
    return { transitioning, run };
}
