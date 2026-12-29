import Dexie, { type IntervalTree, type ObservabilitySet } from 'dexie';
import type { Or3DB } from '~/db/client';
import { nativeConnection, readInterruption, resetDroppedConnection, SHORT_RETRY_DELAYS_MS } from '~/utils/db/connection';
import { err } from '~/utils/errors';

// Required inputs cannot use dbRead's best-effort fallback: a missing recovery
// record or empty history changes what we send. Replay only standalone reads,
// never filters, saves, admission checks or provider calls.
export async function readTurnInput<T>(db: Or3DB, current: () => boolean, query: () => Promise<T>): Promise<T> {
    // Dexie returns null outside a transaction despite its non-null declaration.
    const transaction = Dexie.currentTransaction as typeof Dexie.currentTransaction | null;
    if (transaction) return query();
    const canRetry = () => current() && !db.isRetired;
    const connection = nativeConnection(db);
    try {
        return await query();
    } catch (cause) {
        if (!readInterruption(cause) || !canRetry()) throw cause;
        if (connection) resetDroppedConnection(db, cause, connection);
        await new Promise(resolve => setTimeout(resolve, SHORT_RETRY_DELAYS_MS[0]));
        if (!canRetry()) throw cause;
        try {
            return await query();
        } catch (second) {
            if (!readInterruption(second) || !canRetry()) throw second;
            throw err('ERR_DB_READ_FAILED', 'Could not read conversation data.', {
                source: 'storage', cause: second,
            });
        }
    }
}

// Dexie reports committed writes, including writes from other tabs. Unrelated
// workspaces can cause a conservative cache miss. Never retain message data.
let writes = 0;
let preferenceWrites = 0;
let messageWrites = 0;
let lastMessageKeys: [string, string] | undefined;

// Dexie's primary-key mutation range must contain exactly two point keys.
// Never retain a whole change set from a large import or sync transaction.
function appendedPair(tree: IntervalTree | undefined): [string, string] | undefined {
    if (!tree || !('from' in tree) || tree.from !== tree.to || typeof tree.from !== 'string') return;
    const other = tree.l ?? tree.r;
    if (!other || (tree.l && tree.r) || other.l || other.r || other.from !== other.to || typeof other.from !== 'string') return;
    return [tree.from, other.from];
}

function changed(parts: ObservabilitySet) {
    writes++;
    let messages = false;
    for (const part of Object.keys(parts)) {
        const [index, table] = part.split('/').reverse();
        const name = table?.split('_').at(-1);
        if (name === 'kv' || name === 'tombstones') preferenceWrites++;
        if (name !== 'messages') continue;
        if (!messages) {
            messages = true;
            messageWrites++;
            lastMessageKeys = undefined;
        }
        if (index === '') lastMessageKeys = appendedPair(parts[part]);
    }
}
Dexie.on('storagemutated', changed);
if (import.meta.hot) import.meta.hot.dispose(() => Dexie.on.storagemutated.unsubscribe(changed));

export function captureTurnReads() {
    const start = writes;
    const preferences = preferenceWrites;
    const messages = messageWrites;
    return {
        unchanged: () => writes === start,
        preferencesCurrent: () => preferenceWrites === preferences,
        // Acceptance itself appends the new pair in one atomic transaction.
        priorMessagesCurrent: (user: string, assistant: string) => messageWrites === messages + 1
            && !!lastMessageKeys && lastMessageKeys.includes(user) && lastMessageKeys.includes(assistant),
    };
}
