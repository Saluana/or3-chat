import { z } from 'zod';
import { MAX_MESSAGE_BYTES } from '../../packages/agent-link/src/contract/limits';
import { isAppSecret } from '../../shared/auth/server/app-sign-in';
import { secret, type RemoteDirectory } from './directory';

/** Staging budgets. The guest never submits a hostname, remote address or port in a frame. */
export const guestLimits = {
    authMs: 5_000, loginMs: 90_000, loginBytes: 256 * 1024, queueBytes: 1024 * 1024,
    hostConnections: 16, sourceConnections: 16, pendingPerHostSource: 4, totalConnections: 512,
};
type Limits = typeof guestLimits;

interface Peer {
    websocket: {
        readonly bufferedAmount?: number;
        ping?(): void;
        once?(name: 'pong', callback: () => void): void;
    };
    send(data: string | Uint8Array): unknown;
    terminate(): void;
}
type Entry = { kind: 'control' | 'data' } | { kind: 'guest'; slug: string; alias?: string; site?: string };
interface Waiting { kind: 'waiting'; for: 'control' | 'data'; deadline: number; source: string }
interface Host {
    kind: 'host'; peer: Peer; slug: string; revision: number; generation: number; deadline: number;
    pairs: Map<string, Pair>;
}
interface Pair {
    kind: 'pair'; alias?: string; host: Host; handle: string; guest: Peer; data?: Peer; source: string;
    deadline: number; confirmed: boolean; bytes: number; first?: Uint8Array;
}
const authSchema = z.object({
    credential: z.string().refine(isAppSecret), revision: z.number().int().positive().safe(),
    sharingGeneration: z.number().int().nonnegative().safe(),
}).strict();
const handle = z.string().refine(isAppSecret);
const confirmation = authSchema.omit({ credential: true }).extend({ type: z.literal('authenticated'), handle });
const text = new TextDecoder('utf-8', { fatal: true });
const minute = 60_000;
const MiB = 1024 * 1024;

/** Connection counts and bytes are charged independently of a socket's lifetime. */
class Budget {
    private buckets = new Map<string, { until: number; requests: number; bytes: number }>();
    charge(key: string, now: number, maxStarts: number, maxBytes: number, bytes: number) {
        let bucket = this.buckets.get(key);
        if (!bucket || bucket.until <= now) {
            if (this.buckets.size >= 4096) return false;
            bucket = { until: now + minute, requests: 0, bytes: 0 };
            this.buckets.set(key, bucket);
        }
        if (!bytes) bucket.requests++;
        bucket.bytes += bytes;
        return (bytes > 0 || bucket.requests <= maxStarts) && bucket.bytes <= maxBytes;
    }
    expire(now: number) {
        for (const [key, bucket] of this.buckets) if (now >= bucket.until) this.buckets.delete(key);
    }
}

export class SharedGateway {
    private readonly hosts = new Map<string, Host>();
    private readonly sockets = new Map<Peer, Host | Pair | Waiting>();
    private readonly budget = new Budget();
    private readonly awaitingPong = new WeakSet<Peer>();

    constructor(private readonly directory: RemoteDirectory, private readonly limits: Limits = guestLimits) {
        directory.onDisableAddress = slug => {
            const host = this.hosts.get(slug);
            if (host) for (const pair of host.pairs.values()) if (pair.alias) this.close(pair.guest);
        };
        directory.onWithdraw = slug => {
            const host = this.hosts.get(slug);
            if (host) this.close(host.peer);
        };
    }

    target(url: URL, origin: string | null): Entry | undefined {
        if (!this.directory.shared || url.protocol !== 'https:' || url.search || url.hash || url.username || url.password) return;
        if (url.pathname === '/remote-access/guest' && origin === url.origin) {
            const target = this.directory.resolveHost(url.host, Date.now());
            if (target && !target.legacy) return { kind: 'guest', slug: target.slug, alias: target.alias, ...(target.site && { site: target.site }) };
        }
        if (url.origin !== this.directory.cloudOrigin || origin !== null) return;
        if (url.pathname === '/remote-access/control') return { kind: 'control' };
        if (url.pathname === '/remote-access/data') return { kind: 'data' };
    }

    private live(host: Host, now: number) {
        if (host.deadline > now) return true;
        try {
            const row = this.directory.active(host.slug, now);
            if (row.mode !== 'shared' || row.sharingGeneration !== host.generation || row.revision !== host.revision) return false;
            host.deadline = row.expiresAt;
            return true;
        } catch { return false; }
    }
    available(slug: string, now: number) {
        const host = this.hosts.get(slug);
        return !!host && this.live(host, now);
    }
    private allow(source: string, slug: string, now: number, bytes = 0) {
        return this.budget.charge('all', now, 1_200, 1_024 * MiB, bytes) &&
            this.budget.charge('source:' + source, now, 60, 128 * MiB, bytes) &&
            this.budget.charge('mac:' + slug, now, 120, 256 * MiB, bytes);
    }
    open(peer: Peer, entry: Entry | undefined, source: string, now: number) {
        if (!entry || !source || this.sockets.size >= this.limits.totalConnections) return peer.terminate();
        if (entry.kind !== 'guest') {
            if (!this.budget.charge('host:' + source, now, 180, 4 * MiB, 0) ||
                [...this.sockets.values()].filter(s => s.kind === 'waiting' && s.source === source).length >= this.limits.sourceConnections)
                return peer.terminate();
            this.sockets.set(peer, { kind: 'waiting', for: entry.kind, source, deadline: now + this.limits.authMs });
            return;
        }
        const host = this.hosts.get(entry.slug);
        if (!this.allow(source, entry.slug, now) || !host || !this.live(host, now) ||
            host.pairs.size >= this.limits.hostConnections ||
            [...host.pairs.values()].filter(p => !p.confirmed && p.source === source).length >= this.limits.pendingPerHostSource ||
            [...this.sockets].filter(([socket, p]) => p.kind === 'pair' && p.guest === socket &&
                p.source === source).length >= this.limits.sourceConnections) return peer.terminate();
        const pair: Pair = {
            kind: 'pair', alias: entry.alias, host, guest: peer, source, handle: secret(), confirmed: false, bytes: 0,
            deadline: now + this.limits.loginMs,
        };
        this.sockets.set(peer, pair);
        host.pairs.set(pair.handle, pair);
        this.send(host.peer, JSON.stringify({ type: 'open', handle: pair.handle,
            ...((entry.alias || entry.site) && { origin: this.directory.origin(entry.alias ?? entry.slug, entry.site) }) }));
    }
    private send(peer: Peer, frame: string | Uint8Array) {
        try {
            if ((peer.websocket.bufferedAmount ?? 0) + frame.length > this.limits.queueBytes) return this.close(peer);
            peer.send(frame);
        } catch { this.close(peer); }
    }
    private identify(peer: Peer, state: Waiting, input: unknown, now: number) {
        const auth = (state.for === 'control' ? authSchema : authSchema.extend({ handle })).parse(input);
        const row = this.directory.host(auth.credential, auth.revision, now);
        if (row.mode !== 'shared' || row.expiresAt <= now || row.sharingGeneration !== auth.sharingGeneration)
            return this.close(peer);
        const old = this.hosts.get(row.slug);
        if (state.for === 'control') {
            if (old) this.close(old.peer);
            const host: Host = {
                kind: 'host', peer, slug: row.slug, revision: row.revision, generation: row.sharingGeneration,
                deadline: row.expiresAt, pairs: new Map(),
            };
            this.hosts.set(row.slug, host);
            this.sockets.set(peer, host);
            return this.send(peer, JSON.stringify({ type: 'ready' }));
        }
        const pair = 'handle' in auth && typeof auth.handle === 'string' ? old?.pairs.get(auth.handle) : undefined;
        if (!pair || pair.data || pair.deadline <= now || pair.host.revision !== row.revision ||
            pair.host.generation !== row.sharingGeneration) return this.close(peer);
        pair.data = peer;
        this.sockets.set(peer, pair);
        if (pair.first) this.send(peer, pair.first);
        pair.first = undefined;
    }
    message(peer: Peer, frame: Uint8Array, now: number) {
        const state = this.sockets.get(peer);
        if (!state || !frame.length || frame.length > MAX_MESSAGE_BYTES) return this.close(peer);
        if (state.kind !== 'pair') {
            try {
                if (frame.length > 1024) return this.close(peer);
                const input: unknown = JSON.parse(text.decode(frame));
                if (state.kind === 'waiting') {
                    if (state.deadline <= now) return this.close(peer);
                    return this.identify(peer, state, input, now);
                }
                if (!this.live(state, now)) return this.close(peer);
                const data = confirmation.parse(input);
                const pair = state.pairs.get(data.handle);
                if (pair?.data && pair.deadline > now && state.revision === data.revision &&
                    state.generation === data.sharingGeneration) pair.confirmed = true;
            } catch { this.close(peer); }
            return;
        }
        const pair = state;
        if (!this.live(pair.host, now)) return this.close(pair.host.peer);
        if ((!pair.confirmed && (pair.deadline <= now || (pair.bytes += frame.length) > this.limits.loginBytes)) ||
            !this.allow(pair.source, pair.host.slug, now, frame.length)) return this.close(peer);
        const other = peer === pair.guest ? pair.data : pair.guest;
        if (other) return this.send(other, frame);
        // The first secure handshake message may arrive before the Mac's outbound socket.
        if (pair.first) return this.close(peer);
        pair.first = frame.slice();
    }
    close(peer: Peer) {
        const state = this.sockets.get(peer);
        if (!state) return;
        this.sockets.delete(peer);
        if (state.kind === 'host') {
            this.hosts.delete(state.slug);
            for (const pair of state.pairs.values()) this.close(pair.guest);
        } else if (state.kind === 'pair') {
            state.host.pairs.delete(state.handle);
            const other = peer === state.guest ? state.data : state.guest;
            if (other) {
                this.sockets.delete(other);
                other.terminate();
            }
        }
        peer.terminate();
    }
    /** Node WS handles control frames without touching the sealed application protocol. */
    pulse() {
        for (const peer of this.sockets.keys()) {
            const socket = peer.websocket;
            if (!socket.once || !socket.ping || this.awaitingPong.has(peer)) {
                this.close(peer);
                continue;
            }
            try {
                this.awaitingPong.add(peer);
                socket.once('pong', () => this.awaitingPong.delete(peer));
                socket.ping();
            } catch { this.close(peer); }
        }
    }
    expire(now: number) {
        this.budget.expire(now);
        for (const [peer, state] of this.sockets) {
            if (state.kind === 'host' ? !this.live(state, now) :
                (state.kind !== 'pair' || !state.confirmed) && state.deadline <= now) this.close(peer);
        }
    }
    stop() {
        this.directory.onDisableAddress = undefined;
        this.directory.onWithdraw = undefined;
        for (const peer of this.sockets.keys()) this.close(peer);
    }
}
