import { liveQuery, type Subscription } from 'dexie';
import { nativeConnection, readInterruption, resetDroppedConnection } from './connection';
import type { Or3DB } from '~/db/client';

export const LIVE_QUERY_RETRY_DELAYS_MS = [180, 600, 1500] as const;
export { SHORT_RETRY_DELAYS_MS } from './connection';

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
            let wake: AbortController | undefined;
            function resumeWhenActive() {
                const { window, document } = globalThis as {
                    window?: EventTarget;
                    document?: EventTarget & { visibilityState: string };
                };
                if (!window || !document) return;
                wake = new AbortController();
                const resume = () => {
                    if (document.visibilityState === 'hidden') return;
                    wake?.abort();
                    wake = undefined;
                    if (stopped || !current() || db.isRetired || db.upgradeFailed) return;
                    attempt = 0;
                    bind();
                };
                for (const event of ['online', 'focus', 'pageshow']) window.addEventListener(event, resume, { signal: wake.signal });
                document.addEventListener('visibilitychange', resume, { signal: wake.signal });
            }
            function bind() {
                let connection: IDBDatabase | undefined;
                // Dexie suppresses AbortError and DatabaseClosedError before the
                // observer sees them. Preserve the cause while letting Dexie
                // discard canceled / superseded reads via its own signal.
                subscription = liveQuery(async () => {
                    try {
                        connection = nativeConnection(db);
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
                        if (connection) resetDroppedConnection(db, cause, connection);
                        if (delay === undefined) {
                            if (readInterruption(cause) || (cause as { name?: string } | null)?.name === 'DatabaseClosedError') resumeWhenActive();
                            return observer.error(cause);
                        }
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
                    wake?.abort();
                    if (timer !== undefined) clearTimeout(timer);
                    subscription?.unsubscribe();
                },
            };
        },
    };
}
