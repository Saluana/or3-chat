import { liveQuery, type Subscription } from 'dexie';
import type { Or3DB } from '~/db/client';

export const LIVE_QUERY_RETRY_DELAYS_MS = [180, 600, 1500] as const;
export const SHORT_RETRY_DELAYS_MS = [180, 600] as const;

function resetDroppedConnection(db: Or3DB, cause: unknown) {
    try {
        for (const error of [cause, (cause as { inner?: unknown } | null)?.inner]) {
            const { name, message } = (error ?? {}) as { name?: string; message?: string };
            if (typeof message !== 'string') continue;
            const dropped = name === 'UnknownError'
                ? /connection to indexed database server lost|database connection is closing/i.test(message)
                : name === 'InvalidStateError' && /database connection is closing/i.test(message);
            if (!dropped) continue;

            // WebKit can lose the connection without notifying Dexie. Let the retry reopen it.
            if (db.isOpen()) db.close({ disableAutoOpen: false });
            return;
        }
    } catch {
        // A failed close must not prevent the scheduled retry.
    }
}

class InterruptedRead extends Error {
    constructor(readonly reason: unknown) { super('Database read interrupted'); }
}

// Keep all attempts and their timer under one workspace unsubscribe handle.
export function retryLiveQuery<T>(
    read: () => T | Promise<T>,
    db: Or3DB,
    current: () => boolean,
    delays: readonly number[] = LIVE_QUERY_RETRY_DELAYS_MS,
) {
    return {
        subscribe(observer: { next(value: T): void; error(cause: unknown): void }) {
            let subscription: Subscription | undefined;
            let timer: ReturnType<typeof setTimeout> | undefined;
            let attempt = 0;
            let stopped = false;
            function bind() {
                // Dexie suppresses AbortError and DatabaseClosedError before the
                // observer sees them. Preserve the cause while letting Dexie
                // discard canceled / superseded reads via its own signal.
                subscription = liveQuery(async () => {
                    try {
                        return await read();
                    } catch (cause) {
                        const name = (cause as { name?: string } | null)?.name;
                        if (name === 'DatabaseClosedError' || name === 'AbortError') {
                            throw new InterruptedRead(cause);
                        }
                        throw cause;
                    }
                }).subscribe({
                    next(value) {
                        if (stopped || !current()) return;
                        attempt = 0;
                        observer.next(value);
                    },
                    error(cause) {
                        if (stopped || !current()) return;
                        // A failed Dexie query can still listen for mutations.
                        subscription?.unsubscribe();
                        subscription = undefined;
                        if (cause instanceof InterruptedRead) cause = cause.reason;
                        const delay = delays[attempt++];
                        resetDroppedConnection(db, cause);
                        if (delay === undefined) return observer.error(cause);
                        timer = setTimeout(() => {
                            timer = undefined;
                            if (!stopped && current()) bind();
                        }, delay);
                    },
                });
            }
            bind();
            return {
                unsubscribe() {
                    stopped = true;
                    if (timer !== undefined) clearTimeout(timer);
                    subscription?.unsubscribe();
                },
            };
        },
    };
}
