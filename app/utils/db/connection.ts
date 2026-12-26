import type { Or3DB } from '~/db/client';

export const SHORT_RETRY_DELAYS_MS = [180, 600] as const;

// An adapter without a native handle cannot identify the connection to reset.
export function nativeConnection(db?: { backendDB?(): IDBDatabase | null }) {
    return db?.backendDB?.() ?? undefined;
}

// Dexie may wrap the WebKit exception. A generic abort or UnknownError
// alone is not evidence that the shared handle should be closed.
export function readInterruption(cause: unknown): 'dropped' | 'interrupted' | undefined {
    let interrupted = false;
    for (let depth = 0; depth < 4 && cause && typeof cause === 'object'; depth++) {
        const { name, message, inner, cause: next } = cause as {
            name?: string; message?: string; inner?: unknown; cause?: unknown;
        };
        if (name === 'QuotaExceededError' || name === 'VersionError') return;
        if (typeof message === 'string' && (
            (name === 'UnknownError' && /connection to indexed database server lost/i.test(message)) ||
            ((name === 'InvalidStateError' || name === 'UnknownError') && /database connection is closing/i.test(message))
        )) return 'dropped';
        if (name === 'AbortError' || name === 'UnknownError' || name === 'TransactionInactiveError') interrupted = true;
        cause = inner ?? next;
    }
    return interrupted ? 'interrupted' : undefined;
}

export function resetDroppedConnection(db: Or3DB, cause: unknown, connection?: IDBDatabase) {
    try {
        if (readInterruption(cause) !== 'dropped' || !db.isOpen()) return;
        // A concurrent read may already have replaced this native connection.
        if (connection && db.backendDB() !== connection) return;
        db.close({ disableAutoOpen: false });
    } catch {
        // A failed close must not prevent the scheduled retry.
    }
}
