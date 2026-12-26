import Dexie from 'dexie';
import { getDb, getWorkspaceGeneration, type Or3DB } from './client';
import { dbTry, type DbTryTags } from './dbTry';
import { readInterruption, resetDroppedConnection, SHORT_RETRY_DELAYS_MS } from '~/utils/db/connection';

// One outage can fan out to every visible list. Only the first exhausted
// read reports it for this workspace generation and cooldown window.
const lastFailure = new WeakMap<Or3DB, { generation: number; at: number }>();

// Only standalone queries belong here. Keep hooks, writes and their
// preconditions outside the replayable callback.
export function dbRead<T>(
    db: Or3DB,
    read: (db: Or3DB) => Promise<T>,
    tags: DbTryTags & { op: 'read' },
) {
    const transaction = Dexie.currentTransaction as typeof Dexie.currentTransaction | null;
    if (transaction) return dbTry(() => read(db), tags);
    const generation = getWorkspaceGeneration();
    return dbTry(async () => {
        for (let attempt = 0; ; attempt++) {
            const connection = db.isOpen() ? db.backendDB() : undefined;
            try {
                const result = await read(db);
                if (db.isRetired || generation !== getWorkspaceGeneration()) return;
                return result;
            } catch (cause) {
                const delay = SHORT_RETRY_DELAYS_MS[attempt];
                if (!readInterruption(cause)) throw cause;
                if (generation !== getWorkspaceGeneration()) return;
                if (db.isRetired) return;
                if (delay === undefined || db !== getDb()) {
                    const prior = lastFailure.get(db);
                    const at = Date.now();
                    if (prior?.generation === generation && at - prior.at < 30_000) return;
                    lastFailure.set(db, { generation, at });
                    throw cause;
                }
                if (connection) resetDroppedConnection(db, cause, connection);
                await new Promise(resolve => setTimeout(resolve, delay));
                if (generation !== getWorkspaceGeneration() || db !== getDb()) return;
            }
        }
    }, tags);
}
