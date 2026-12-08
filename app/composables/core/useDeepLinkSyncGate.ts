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

    function waitForCoverage(getDatabase: () => Or3DB, scope: SyncScope, target: DeepLinkTarget,
        allowColdWait = true, isCurrent = () => true): Promise<GateResult> {
        cancel();
        return new Promise((resolve) => {
            let done = false;
            let waited = false;
            let reading = false;
            let timer: ReturnType<typeof setTimeout> | undefined;
            let subscription: ReturnType<ReturnType<typeof liveQuery>['subscribe']> | undefined;
            const finish = (result: GateResult) => {
                if (done) return;
                done = true;
                clearTimeout(timer);
                subscription?.unsubscribe();
                cancelPending = undefined;
                progress.value = null;
                resolve(result);
            };
            cancelPending = () => finish('cancelled');
            const read = (db: Or3DB) => db.transaction('r', [
                db.sync_state, db.snapshot_staging, target.kind === 'doc' ? db.posts : db.threads,
            ], async () => {
                const pending = await readSnapshotBootstrapProgress(db, scope);
                // Only a link that had to wait for its item also waits for the
                // catch-up. Staging never changes live records, so an item already
                // on this device opens at once: a new chat, offline data, or a
                // workspace refreshing an old copy.
                if (pending && waited && navigator.onLine) return pending;
                const record = target.kind === 'doc' ? await db.posts.get(target.id) : await db.threads.get(target.id);
                if (record && !record.deleted && (target.kind !== 'doc' || ('postType' in record && record.postType === 'doc'))) return null;
                if (pending) return pending;
                if (!allowColdWait || await db.sync_state.get(getSyncStateId(scope))) return null;
                return { phase: 'downloading', downloadedRecords: 0 } as const;
            });
            const publish = (db: Or3DB, state: Awaited<ReturnType<typeof read>>) => {
                if (done) return;
                if (!isCurrent()) { finish('cancelled'); return; }
                if (db !== getDatabase()) { scheduleCheck(); return; }
                if (!state) { finish(waited ? 'waited' : 'ready'); return; }
                waited = true;
                progress.value = { target, ...state };
                scheduleCheck();
            };
            // Browser archive installs / workspace DB reopen can miss a
            // Dexie notification. Only while waiting, read the small local
            // readiness records at most once per second; never pull or poll Cloud.
            function scheduleCheck() {
                if (done || timer || reading) return;
                timer = setTimeout(async () => {
                    timer = undefined;
                    if (!isCurrent()) { finish('cancelled'); return; }
                    const db = getDatabase();
                    reading = true;
                    try { publish(db, await read(db)); }
                    catch { /* A closed handle can be replaced on the next check. */ }
                    finally { reading = false; scheduleCheck(); }
                }, 1000);
            }
            const observed = getDatabase();
            subscription = liveQuery(() => read(observed)).subscribe({
                next: (state) => publish(observed, state),
                error: () => {
                    if (waited || observed !== getDatabase()) scheduleCheck();
                    else finish('ready');
                },
            });
        });
    }

    return { progress, waitForCoverage, cancel };
}
