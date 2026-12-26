import { subscribePrivateCacheReset } from '~/utils/private-cache-reset';
import { isBrowser } from '~/utils/env';
import { getWorkspaceGeneration } from '~/db/client';
import { getLocalWorkspaceSession } from '~/composables/auth/useLocalWorkspaceSession';

const FRESH_MS = 60_000;
const MAX_WORKSPACES = 12;
type Entry<T> = {
    scope: string;
    value?: T;
    fetchedAt: number;
    pending?: { controller: AbortController; readers: number; result: Promise<T> };
};

function scopeKey() {
    const session = getLocalWorkspaceSession();
    return JSON.stringify([getWorkspaceGeneration(), session?.user?.id, session?.workspace?.id,
        session?.role, session?.authorizationRevision]);
}

function abortable<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
    return new Promise<T>((resolve, reject) => {
        const abort = () => reject(signal.reason);
        const cleanup = () => signal.removeEventListener('abort', abort);
        if (signal.aborted) abort();
        else signal.addEventListener('abort', abort, { once: true });
        promise.then(resolve, reject).then(cleanup);
    });
}

/** Read-only, in-memory settings. Only the invalidation signal crosses tabs.
 * The server still enforces the current workspace policy on every request. */
export function workspaceSettingCache<T>(name: string) {
    const entries = new Map<string, Entry<T>>();
    let channel: BroadcastChannel | undefined;
    function clear() {
        for (const entry of entries.values()) entry.pending?.controller.abort();
        entries.clear();
    }
    let stop: (() => void) | undefined;
    function observe() {
        if (stop || !isBrowser()) return;
        stop = subscribePrivateCacheReset(clear);
        try {
            const browser = globalThis as { window?: { BroadcastChannel?: typeof BroadcastChannel } };
            const Channel = browser.window?.BroadcastChannel;
            if (!Channel) return;
            channel = new Channel('or3:setting:' + name);
            channel.onmessage = event => { if (event.data === 'invalidate') clear(); };
        } catch { /* TTL still bounds freshness in restricted browser contexts. */ }
    }
    if (import.meta.hot) import.meta.hot.dispose(() => { channel?.close(); stop?.(); clear(); });

    async function read(id: string, load: (signal: AbortSignal) => Promise<T>,
        options: { signal?: AbortSignal; refresh?: boolean; allowStale?: boolean } = {}): Promise<T> {
        const { signal } = options;
        signal?.throwIfAborted();
        // Server-side callers must never share a module-level session cache.
        if (!isBrowser()) return load(signal ?? new AbortController().signal);
        observe();
        const scope = scopeKey();
        let entry = entries.get(id);
        if (entry?.scope !== scope) {
            entry?.pending?.controller.abort();
            entry = { scope, fetchedAt: 0 };
            entries.set(id, entry);
        }
        if (!entry.pending && !options.refresh && entry.value !== undefined &&
            Date.now() - entry.fetchedAt < FRESH_MS) return entry.value;
        if (!entry.pending) {
            const controller = new AbortController();
            const deadline = setTimeout(() => controller.abort(new DOMException('Settings timed out', 'TimeoutError')), 30_000);
            const result = abortable(Promise.resolve().then(() => {
                controller.signal.throwIfAborted();
                return load(controller.signal);
            }), controller.signal).then(value => {
                controller.signal.throwIfAborted();
                if (scope !== scopeKey() || entries.get(id) !== entry) throw new DOMException('Scope changed', 'AbortError');
                entry.value = value;
                entry.fetchedAt = Date.now();
                return value;
            }).finally(() => {
                clearTimeout(deadline);
                if (entry.pending?.controller === controller) entry.pending = undefined;
                if (entries.size > MAX_WORKSPACES) {
                    for (const [key, other] of entries) {
                        if (entries.size <= MAX_WORKSPACES) break;
                        if (other !== entry && !other.pending) entries.delete(key);
                    }
                }
            });
            entry.pending = { controller, readers: 0, result };
        }
        const pending = entry.pending;
        pending.readers++;
        try {
            return await (signal ? abortable(pending.result, signal) : pending.result);
        } catch (error) {
            signal?.throwIfAborted();
            const failure = error as { status?: number; statusCode?: number; response?: { status?: number } } | undefined;
            const status = failure?.status ?? failure?.statusCode ?? failure?.response?.status;
            if (status === 401 || status === 403 || status === 404) {
                if (entries.get(id) === entry) entries.delete(id);
                throw error;
            }
            if (options.allowStale && entry.value !== undefined && entries.get(id) === entry &&
                scopeKey() === scope && !(error instanceof DOMException && error.name === 'AbortError')) return entry.value;
            throw error;
        } finally {
            if (--pending.readers === 0 && entry.pending === pending) {
                entry.pending = undefined;
                pending.controller.abort();
            }
        }
    }

    return {
        read, clear,
        invalidate() {
            observe();
            clear();
            try { channel?.postMessage('invalidate'); } catch { /* Best effort across tabs. */ }
        },
    };
}
