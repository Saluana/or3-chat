import { liveQuery } from 'dexie';
import { computed, shallowRef, watch, type ComputedRef } from 'vue';
import { getSyncStateId } from '~/core/sync/cursor-manager';
import { protocolPauseId } from '~/core/sync/history-incarnation';
import { getActiveSyncProvider } from '~/core/sync/sync-provider-registry';
import { readSnapshotBootstrapProgress } from '~/core/sync/snapshot-applier';
import type { Or3DB } from '~/db/client';

export type WorkspaceBootstrapScope = {
    workspaceId: string;
    principalId: string;
    role?: string;
    allowColdWait: boolean;
};
type ConnectionStatus = 'syncing' | 'paused';
type BootstrapStatus = { status: ConnectionStatus | 'offline'; progress?: number; finishing: boolean };
type ConnectedState = BootstrapStatus & { status: ConnectionStatus };

export function useWorkspaceBootstrapStatus(
    scope: ComputedRef<WorkspaceBootstrapScope | null>,
    online: () => boolean,
    getDatabase: () => Or3DB,
) {
    const visible = shallowRef<ConnectedState | null>(null);
    const key = computed(() => {
        const current = scope.value;
        return current ? JSON.stringify([current.workspaceId, current.principalId, current.role, current.allowColdWait]) : '';
    });
    watch([key, () => scope.value ? getDatabase() : null], ([, db], _, onCleanup) => {
        visible.value = null;
        const current = scope.value;
        if (!current || !db) return;

        let disposed = false;
        let pending: ConnectedState | null = null;
        let reveal: ReturnType<typeof setTimeout> | undefined;
        const read = (db: Or3DB) => db.transaction('r', [db.sync_state, db.snapshot_staging], async () => {
            const progress = await readSnapshotBootstrapProgress(db, current);
            const covered = await db.sync_state.get(getSyncStateId(current));
            if (!progress && (!current.allowColdWait || covered)) return null;
            const provider = getActiveSyncProvider();
            const blocked = provider && (await db.sync_state.get(protocolPauseId(provider.id, current)))?.protocolPause;
            const recordProgress = progress?.totalRecords
                ? progress.downloadedRecords / progress.totalRecords : undefined;
            return { status: blocked ? 'paused' as const : 'syncing' as const, progress: recordProgress,
                finishing: progress?.phase === 'catching-up' || recordProgress === 1 };
        });

        function publish(state: ConnectedState | null) {
            if (disposed) return;
            pending = state;
            if (!state) {
                clearTimeout(reveal);
                reveal = undefined;
                visible.value = null;
                return;
            }
            if (visible.value) visible.value = state;
            else if (!reveal) reveal = setTimeout(() => {
                reveal = undefined;
                if (!disposed) visible.value = pending;
            }, 1000);
        }

        const subscription = liveQuery(() => read(db)).subscribe({
            next: publish,
            error: () => publish(null),
        });
        onCleanup(() => {
            disposed = true;
            subscription.unsubscribe();
            clearTimeout(reveal);
        });
    }, { immediate: true, flush: 'sync' });

    return computed<BootstrapStatus | null>(() => visible.value && { ...visible.value, status: !online() ? 'offline' : visible.value.status });
}
