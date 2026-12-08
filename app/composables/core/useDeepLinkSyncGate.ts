import { liveQuery } from 'dexie';
import { onScopeDispose, shallowRef } from 'vue';
import { getSyncStateId } from '~/core/sync/cursor-manager';
import { readSnapshotBootstrapProgress } from '~/core/sync/snapshot-applier';
import type { Or3DB } from '~/db/client';
import type { SyncScope } from '~~/shared/sync/types';

export type DeepLinkTarget = { kind: 'chat' | 'doc'; id: string };
export type DeepLinkProgress = {
    target: DeepLinkTarget;
    phase: 'downloading' | 'catching-up';
    downloadedRecords: number;
};
type GateResult = 'ready' | 'waited' | 'cancelled';

export function useDeepLinkSyncGate() {
    const progress = shallowRef<DeepLinkProgress | null>(null);
    let cancelPending: (() => void) | undefined;
    const cancel = () => cancelPending?.();
    onScopeDispose(cancel);

    function waitForCoverage(db: Or3DB, scope: SyncScope, target: DeepLinkTarget, allowColdWait = true): Promise<GateResult> {
        cancel();
        return new Promise((resolve) => {
            let done = false;
            let waited = false;
            let subscription: ReturnType<ReturnType<typeof liveQuery>['subscribe']> | undefined;
            const finish = (result: GateResult) => {
                if (done) return;
                done = true;
                subscription?.unsubscribe();
                cancelPending = undefined;
                progress.value = null;
                resolve(result);
            };
            cancelPending = () => finish('cancelled');
            subscription = liveQuery(() => db.transaction('r', [
                db.sync_state, db.snapshot_staging, target.kind === 'doc' ? db.posts : db.threads,
            ], async () => {
                const pending = await readSnapshotBootstrapProgress(db, scope);
                if (pending) return pending;
                if (!allowColdWait || await db.sync_state.get(getSyncStateId(scope))) return null;

                // A locally created item can exist before this device ever
                // talks to Cloud. Don't make known offline data wait on sync.
                const record = target.kind === 'doc' ? await db.posts.get(target.id) : await db.threads.get(target.id);
                if (record && !record.deleted && (target.kind !== 'doc' || ('postType' in record && record.postType === 'doc'))) return null;
                return { phase: 'downloading', downloadedRecords: 0 } as const;
            })).subscribe({
                next(state) {
                    if (done) return;
                    if (!state) { finish(waited ? 'waited' : 'ready'); return; }
                    waited = true;
                    progress.value = { target, ...state };
                },
                // Let ordinary validation handle an inaccessible local database.
                error: () => finish(waited ? 'cancelled' : 'ready'),
            });
        });
    }

    return { progress, waitForCoverage, cancel };
}
