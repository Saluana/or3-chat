import { hasWorker, notifyWorker } from './muse-followup';
import { createHash, randomBytes } from 'node:crypto';
import { setResponseHeader, setResponseStatus, type H3Event } from 'h3';
import type { CloudAgent } from '../../shared/mcp/cloud-agents';
import type { Grant, InboxStore } from './store';
import { availability, authorize, limit, visitor } from './runtime';
import { isMuse } from './issuer';

const kind = 'MuseSignal';
type Signal = { id: string; channel: string; seen: number; backup?: number };
function signal(store: InboxStore, key: string, byChannel = false): Signal | undefined {
    const row = store.findIssuer(kind, key, byChannel);
    if (row) return JSON.parse(row.payload) as Signal;
}
function save(store: InboxStore, grant: Grant, value: Signal) {
    store.saveIssuer({ kind, id: grant.id, uid: value.channel, binding: grant.binding,
        owner: grant.owner, expires: grant.expires, payload: JSON.stringify(value) });
}

// Two missed half-hour check-ins. Short pauses in Muse's scheduler are normal.
// The signal link proves only that the listener is polling, never that a message was read.
const OFFLINE_AFTER_MS = 60 * 60_000;
export function museDelivery(store: InboxStore, grant: Grant, origin: string): Pick<CloudAgent, 'delivery' | 'lastContactAt' | 'lastBackupAt'> {
    const value = grant.status === 'active' && grant.expires > Date.now() && signal(store, grant.id);
    if (!value) return { delivery: { kind: 'manual' } };
    return {
        delivery: { kind: 'hook', url: origin + '/api/mcp?muse-signal=' + value.channel,
            ready: value.seen > 0 && value.seen > Date.now() - OFFLINE_AFTER_MS },
        lastContactAt: value.seen || undefined,
        lastBackupAt: value.backup,
    };
}

export function setMuseDelivery(store: InboxStore, grant: Grant, enabled: boolean) {
    if (!isMuse(grant.binding) || grant.status !== 'active') throw Error('denied');
    if (!enabled) {
        store.removeIssuer(kind, grant.id);
        wakeMuse(grant.id);
    } else if (!signal(store, grant.id)) {
        if (!store.museSignal || !store.queuedMuse || !store.renewMuse) throw Error('unavailable');
        save(store, grant, { id: grant.id, channel: randomBytes(16).toString('hex'), seen: 0 });
    }
}

// Wake locally on send. Recheck periodically for a different worker, expiry or revocation.
const waiting = new Map<string, Set<() => void>>();
let active = 0;
export function wakeMuse(id: string) {
    notifyWorker(id);
    waiting.get(id)?.forEach(wake => wake());
}

export async function pollMuse(event: H3Event) {
    setResponseHeader(event, 'Cache-Control', 'private, no-store');
    setResponseHeader(event, 'Content-Type', 'text/plain');
    const empty = (status: number) => { setResponseStatus(event, status); return ''; };
    const match = /^\/api\/mcp\?muse-signal=([a-f0-9]{32})(&backup=1)?$/.exec(event.node.req.url ?? '');
    if (!match) return empty(404);
    const channel = match[1]!;
    const backup = !!match[2];
    const client = visitor(event);
    await limit(event, 'signal:' + client.address, 180);
    const app = await availability();
    if (typeof app === 'string' || !app.muse || !app.store.museSignal) return empty(503);
    if (client.host !== new URL(app.origin).host) return empty(404);
    const { store } = app;
    const value = signal(store, channel, true);
    if (!value) return empty(410);
    const { id } = value;
    const listeners = waiting.get(id) ?? new Set<() => void>();
    if (active >= 256 || listeners.size >= 2) return empty(429);
    const res = event.node.res;
    let notify: (() => void) | undefined;
    const wake = () => notify?.();
    listeners.add(wake);
    waiting.set(id, listeners);
    active++;
    res.once('close', wake);
    const deadline = Date.now() + 90_000;
    try {
        while (Date.now() < deadline) {
            const { grant } = await authorize(id);
            if (!isMuse(grant.binding) || grant.status !== 'active') return empty(410);
            const current = signal(store, id);
            if (current?.channel !== channel) return empty(410);
            const field = backup ? 'backup' : 'seen';
            if (!current[field] || current[field] < Date.now() - 60_000)
                save(store, grant, { ...current, [field]: Date.now() });
            // Never mark a turn fetched. Only the authenticated connector can do that.
            const request = !hasWorker(id) && store.museSignal!(id);
            if (request) return createHash('sha256').update(channel + request).digest('hex');
            if (backup) return empty(204);
            const remaining = deadline - Date.now();
            if (remaining <= 0 || res.destroyed) break;
            await new Promise<void>(resolve => {
                const timer = setTimeout(resolve, Math.min(10_000, remaining));
                notify = () => { clearTimeout(timer); resolve(); };
            });
        }
        return empty(204);
    } catch (error) {
        return empty(error instanceof Error && error.message === 'denied' ? 410 : 503);
    } finally {
        res.off('close', wake);
        listeners.delete(wake);
        if (!listeners.size) waiting.delete(id);
        active--;
    }
}
