import { shallowReactive } from 'vue';
import { getDb, getWorkspaceGeneration, type Or3DB } from '~/db/client';

// Workspace-scoped ephemeral ownership, following the existing document store's
// captured-DB pattern. This stores locks only, never an unregistered global service.
const sourceLocks = new WeakMap<Or3DB, Map<string, string>>();
export function getSourceLocks(db: Or3DB): Map<string, string> {
    let locks = sourceLocks.get(db);
    if (!locks) { locks = shallowReactive(new Map<string, string>()); sourceLocks.set(db, locks); }
    return locks;
}
/** Pure workspace-scoped lock observation for action registries. */
export function isThreadCompactionActive(threadId: string): boolean {
    return getSourceLocks(getDb()).has(`${getWorkspaceGeneration()}:${threadId}`);
}
