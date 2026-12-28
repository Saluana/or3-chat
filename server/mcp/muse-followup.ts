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
export async function waitForFollowup(store: InboxStore, grant: Grant, res: ServerResponse,
    access: () => Promise<{ grant: Grant; store: InboxStore }>, read: () => void) {
    const { id } = grant;
    const enabled = () => store.findIssuer('MuseSignal', id);
    const initial = enabled();
    if (!initial || res.destroyed || hasWorker(id) || workers.size >= 128 || !store.queuedMuse) return;
    const channel = (JSON.parse(initial.payload) as { channel: string }).channel;
    if (!channel) return;
    let finish: () => void = () => {};
    let disconnected = false;
    const close = () => { disconnected = true; finish(); };
    const closed = () => disconnected || res.destroyed;
    try {
        await new Promise<void>(resolve => {
            const timer = setTimeout(() => finish(), 22_000);
            finish = () => { clearTimeout(timer); resolve(); };
            workers.set(id, finish);
            res.once('close', close);
            if (store.queuedMuse?.(id)) finish();
        });
        if (closed() || !store.queuedMuse(id)) return;
        // Recheck the bearer, grant, membership and opt-in after the wait.
        const current = await access();
        if (closed() || current.store !== store || current.grant.id !== id ||
            current.grant.binding !== grant.binding || current.grant.status !== 'active' ||
            !store.findIssuer('MuseSignal', channel, true)) return;
        read();
    } finally {
        res.off('close', close);
        workers.delete(id);
        // A send can wake the poll before the handoff fails its access recheck.
        // Release that suppression immediately, even on a disconnect.
        wakeMuse(id);
    }
}
