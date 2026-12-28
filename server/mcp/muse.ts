import { hasWorker, waiting, wakeMuse } from './muse-followup';
import { createHash, randomBytes } from 'node:crypto';
import { setResponseHeader, setResponseStatus, type H3Event } from 'h3';
import type { CloudAgent } from '../../shared/mcp/cloud-agents';
import { replaceIssuer, type Grant, type InboxStore } from './store';
import { audit, availability, authorize, limit, visitor } from './runtime';
import { isMuse } from './issuer';

export { wakeMuse };

const kind = 'MuseSignal';
type Signal = { id: string; channel: string; seen: number; backup?: number };
async function signal(store: InboxStore, key: string, byChannel = false) {
    const row = await store.findIssuer(kind, key, byChannel);
    if (row) return { value: JSON.parse(row.payload) as Signal, payload: row.payload };
}
function save(store: InboxStore, grant: Grant, value: Signal, expected: string | null) {
    return replaceIssuer(store, expected, { kind, id: grant.id, uid: value.channel, binding: grant.binding,
        owner: grant.owner, expires: grant.expires, payload: JSON.stringify(value) });
}

// The signal link proves only that the listener is polling, never that a message was read.
const OFFLINE_AFTER_MS = 3 * 60_000;
export async function museDelivery(store: InboxStore, grant: Grant, origin: string): Promise<Pick<CloudAgent, 'delivery' | 'lastContactAt' | 'lastBackupAt'>> {
    const value = grant.status === 'active' && grant.expires > Date.now() && (await signal(store, grant.id))?.value;
    if (!value) return { delivery: { kind: 'manual' } };
    return {
        delivery: { kind: 'hook', url: origin + '/api/mcp?muse-signal=' + value.channel,
            ready: value.seen > 0 && value.seen > Date.now() - OFFLINE_AFTER_MS },
        lastContactAt: value.seen || undefined,
        lastBackupAt: value.backup,
    };
}

export async function setMuseDelivery(store: InboxStore, grant: Grant, enabled: boolean) {
    if (!isMuse(grant.binding) || grant.status !== 'active') throw Error('denied');
    if (!enabled) {
        await store.removeIssuer(kind, grant.id);
        wakeMuse(grant.id);
    } else if (!await signal(store, grant.id)) {
        if (!store.museSignal || !store.queuedMuse || !store.renewMuse) throw Error('unavailable');
        await save(store, grant, { id: grant.id, channel: randomBytes(16).toString('hex'), seen: 0 }, null);
    }
}

// Backups never hold a long poll. A busy primary pool must leave room for one.
const backups = new Set<string>();
let active = 0;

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
    const value = (await signal(store, channel, true))?.value;
    if (!value) return empty(410);
    const { id } = value;
    const listeners = waiting.get(id) ?? new Set<() => void>();
    if (active >= 256 || (backup ? backups.has(id) : listeners.size >= 2)) {
        audit(backup ? 'muse_backup' : 'muse_primary', active >= 256 ? 'global_limit' : 'inbox_limit', id);
        return empty(429);
    }
    const res = event.node.res;
    let notify: (() => void) | undefined;
    let notified = false;
    const wasNotified = () => notified;
    const wake = () => { notified = true; notify?.(); };
    if (backup) backups.add(id);
    else {
        listeners.add(wake);
        waiting.set(id, listeners);
    }
    active++;
    let closed = false;
    const disconnected = () => closed || res.destroyed;
    const close = () => { closed = true; wake(); };
    res.once('close', close);
    const deadline = Date.now() + 90_000;
    let conflicts = 0;
    try {
        while (!disconnected() && Date.now() < deadline) {
            notified = false;
            const { grant } = await authorize(id, false, store);
            if (disconnected()) break;
            if (!isMuse(grant.binding) || grant.status !== 'active') return empty(410);
            const current = await signal(store, id);
            if (current?.value.channel !== channel) return empty(410);
            if (disconnected()) break;
            const field = backup ? 'backup' : 'seen';
            if (!current.value[field] || current.value[field] < Date.now() - 60_000) {
                // A concurrent backup or owner switch may have won. Re-read
                // before merging timestamps, and never recreate a removed hook.
                if (!await save(store, grant, { ...current.value, [field]: Date.now() }, current.payload)) {
                    if (++conflicts > 3) return empty(503);
                    continue;
                }
            }
            // Never mark a turn fetched. Only the authenticated connector can do that.
            const request = !hasWorker(id) && await store.museSignal!(id, backup);
            if (disconnected()) break;
            if (request && !hasWorker(id)) {
                if (!await store.findIssuer(kind, channel, true)) return empty(410);
                return createHash('sha256').update(channel + request).digest('hex');
            }
            if (backup) return empty(204);
            if (wasNotified()) continue;
            const remaining = deadline - Date.now();
            if (remaining <= 0) break;
            await new Promise<void>(resolve => {
                const timer = setTimeout(resolve, Math.min(10_000, remaining));
                notify = () => { clearTimeout(timer); resolve(); };
            });
            notify = undefined;
        }
        return empty(204);
    } catch (error) {
        return empty(error instanceof Error && error.message === 'denied' ? 410 : 503);
    } finally {
        res.off('close', close);
        if (backup) backups.delete(id);
        else {
            listeners.delete(wake);
            if (!listeners.size) waiting.delete(id);
        }
        active--;
    }
}
