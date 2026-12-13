import { computed, getCurrentScope, onScopeDispose, shallowRef, watch, type Ref } from 'vue';
import type { WorkspaceSummary } from '~/core/workspace/types';
import type { Or3DB } from '~/db/client';
import { getKvByName, setKvByName } from '~/db/kv';

/** The device-only snapshot is for display. It never authorizes a workspace operation. */
export function useWorkspaceManagerCache(
    baseDb: Or3DB,
    cacheKey: string,
    accountId: Readonly<Ref<string | null>>,
) {
    const snapshot = shallowRef<WorkspaceSummary[]>([]);
    let accountRevision = 0;
    let revision = 0;

    function reset() {
        accountRevision++;
        revision++;
        snapshot.value = [];
    }
    watch(accountId, reset, { flush: 'sync' });
    if (getCurrentScope()) onScopeDispose(reset);

    function captureAccount() {
        const owner = accountId.value;
        const token = accountRevision;
        return Object.assign(
            () => !!owner && accountId.value === owner && accountRevision === token,
            { owner }
        );
    }

    async function loadCache() {
        const owner = accountId.value;
        if (!owner) return;
        const token = ++revision;
        try {
            const cached = await getKvByName(cacheKey, baseDb);
            if (!cached?.value || token !== revision) return;
            const parsed = JSON.parse(cached.value) as {
                accountId?: unknown;
                activeId?: unknown;
                workspaces?: WorkspaceSummary[];
            } | null;
            // Snapshots from before account attribution cannot be safely displayed.
            if (parsed?.accountId !== owner || !Array.isArray(parsed.workspaces)) return;
            snapshot.value = parsed.workspaces.map(workspace => ({
                ...workspace,
                isActive: workspace.id === parsed.activeId,
            }));
        } catch {
            // The server list is still available if local storage cannot be read.
        }
    }

    async function saveCache(list: WorkspaceSummary[], owner = accountId.value) {
        if (!owner || owner !== accountId.value) return;
        const token = ++revision;
        snapshot.value = list;
        const activeId = list.find(workspace => workspace.isActive)?.id ?? null;
        try {
            await setKvByName(
                cacheKey,
                JSON.stringify({ accountId: owner, workspaces: list, activeId }),
                baseDb,
                { isValid: () => token === revision && owner === accountId.value },
            );
        } catch {
            // A successful server mutation must not look failed if storage is full.
            if (import.meta.dev && token === revision) console.warn('[workspaces] Could not cache workspace list');
        }
    }

    return { workspaces: computed(() => snapshot.value), captureAccount, loadCache, saveCache };
}
