import type { ServerResponse } from 'node:http';
import type { Grant, InboxStore } from './store';

const workers = new Map<string, () => void>();
export const hasWorker = (id: string) => workers.has(id);
export const notifyWorker = (id: string) => workers.get(id)?.();

// Wake locally on send. Polls also check periodically for cross-process sends.
export const waiting = new Map<string, Set<() => void>>();
export function wakeMuse(id: string) {
    notifyWorker(id);
    waiting.get(id)?.forEach(wake => wake());
}

// The reply is already durable. Hold only the authenticated worker's response,
// leaving headroom for the 30-second upstream timeout. No database lock is held.
type Access = { grant: Grant; store: InboxStore; mayUseTools?: boolean };
export async function waitForFollowup(store: InboxStore, grant: Grant, res: ServerResponse,
    access: () => Promise<Access>, read: (access: Access) => void | Promise<void>) {
    const { id } = grant;
    if (res.destroyed || hasWorker(id) || workers.size >= 128 || !store.queuedMuse) return;
    // Reserve before the first remote lookup, so a notification cannot be lost.
    const { promise, resolve } = Promise.withResolvers<void>();
    const timer = setTimeout(resolve, 22_000);
    const finish = () => { clearTimeout(timer); resolve(); };
    let disconnected = false;
    const close = () => { disconnected = true; finish(); };
    const closed = () => disconnected || res.destroyed;
    workers.set(id, finish);
    res.once('close', close);
    try {
        const initial = await store.findIssuer('MuseSignal', id);
        if (!initial || closed()) return;
        const channel = (JSON.parse(initial.payload) as { channel: string }).channel;
        if (!channel) return;
        if (!await store.queuedMuse(id)) await promise;
        if (closed() || !await store.queuedMuse(id)) return;
        // Recheck the bearer, grant, membership and opt-in after the wait.
        const current = await access();
        if (closed() || current.store !== store || current.grant.id !== id ||
            current.grant.binding !== grant.binding || current.grant.status !== 'active' ||
            !await store.findIssuer('MuseSignal', channel, true) || closed()) return;
        await read(current);
    } finally {
        finish();
        res.off('close', close);
        workers.delete(id);
        // A send can wake the poll before the handoff fails its access recheck.
        // Release that suppression immediately, even on a disconnect.
        wakeMuse(id);
    }
}
