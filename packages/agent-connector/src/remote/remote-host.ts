/**
 * This computer, open to the devices linked to it. It is reachable only while it has to be: during a
 * link, or when access is on and at least one device is linked.
 */
import {
    encodeFrame, hashRequest, LinkError, linkErrorText, matchAction, MAX_CONNECTIONS_PER_DEVICE, toBase64Url,
    type ActionName, type ByeReason, type Caller, type HostProvider, type LinkedDevice, type LinkedDeviceChange, type LinkStatus, type LockState, type MessagePipe,
    type Route, type RunningHost,
} from '../../../agent-link/src/contract/index.ts';
import { createIrohHostProvider } from '../../../agent-link/src/providers/iroh/host.ts';
import { answer, type Visitor } from '../../../agent-link/src/secure/channel.ts';
import type { StaticKey } from '../../../agent-link/src/secure/noise.ts';
import { connectBytes } from '../../../agent-link/src/secure/proof.ts';
import { HostSession } from '../../../agent-link/src/session/index.ts';
import { bodyLimit, type AgentApi, type AgentApiOptions, type LinkControl } from '../server/agent-api.ts';
import type { HostPrompts } from '../server/host-prompts.ts';
import type { JournalStore, LinkedDeviceRecord } from '../storage/index.ts';
import { remoteClosed, type HostAuthority } from '../trust/index.ts';
import { DeviceLock } from './device-lock.ts';
import { channelKey, networkKey } from './host-keys.ts';
import { askOnHost } from './host-question.ts';
import { inTime, Linking } from './linking.ts';
import { isSigned, isSignedBy } from './signed-send.ts';

/** Strangers who know the address can knock. This many at once, and no more. */
const MAX_HANDSHAKES = 16;
const RETRY_MS = [2_000, 5_000, 15_000, 60_000];
/** Only words that reach an agent start the 15 minutes again. A page can't stay unlocked by reading or renaming. */
const SENDS: ReadonlySet<ActionName | undefined> = new Set<ActionName>(['sendMessage', 'queueMessage', 'sendQueued', 'freshSession', 'resolveApproval']);
/** How long an open connection gets to show that its page is still there, when another one needs the room. */
const STILL_THERE_MS = 2_000;
/** Time for a last word to reach the devices before the door closes. */
const GOODBYE_MS = 1_000;

export interface RemoteHostOptions {
    /** OR3's own relay. Without it, iroh's public development relays: made-up messages only. */
    relayUrl?: string;
    /** Nobody can show a dialog, so a question waits for `allowInTerminal`. Say so on this terminal. */
    onTerminalQuestion?(): void;
    /** Another way to be reached, for tests. */
    provider?(options: { secretKey: Uint8Array; onRouteChange(route: Route): void }): HostProvider;
    handshakeMs?: number;
    /** A clock that only goes forward, for tests. */
    ticks?: () => number;
}
/** Pass `link` to the connector's API. Start it after the API, and stop it before. */
export interface RemoteHost {
    link: NonNullable<AgentApiOptions['link']>;
    start(): Promise<void>;
    /** The computer is about to sleep, or woke up. */
    power(state: 'sleeping' | 'awake'): void;
    stop(): Promise<void>;
}
export function createRemoteHost(options: RemoteHostOptions = {}): RemoteHost {
    let remote: Remote | undefined;
    return {
        link: (context) => (remote = new Remote(options, context)),
        start: async () => remote?.open(),
        power: (state) => void (state === 'sleeping' && remote?.sleeping()),
        stop: async () => remote?.stop(),
    };
}

/** The time left moves by itself. Only a new state, or a new end, is news. */
const news = (lock: LockState) => JSON.stringify(
    lock.state === 'unlocked' ? { ...lock, remainingMs: 0, until: Math.round(lock.until / 10_000) } : lock);
interface Live { session: HostSession; pipe: MessagePipe; deviceId: string; readingKey: string; told: string }

class Remote implements LinkControl {
    #options: RemoteHostOptions;
    #store: JournalStore;
    #authority: HostAuthority;
    #prompts: HostPrompts;
    #api: AgentApi;
    #lock: DeviceLock;
    #linking: Linking;
    #key?: Promise<StaticKey>;
    #live = new Set<Live>();
    #listeners = new Set<(what: 'link' | 'devices') => void>();
    #ready = false;
    #running?: RunningHost;
    #starting?: Promise<RunningHost>;
    /** The same address can't be opened again before it is closed. */
    #closing: Promise<void> = Promise.resolve();
    #handshakes = 0;
    #failures = 0;
    #retryAt = 0;
    #idleSince?: number;
    constructor(options: RemoteHostOptions, { store, authority, prompts, api }: Parameters<RemoteHost['link']>[0]) {
        this.#options = options;
        this.#store = store;
        this.#authority = authority;
        this.#prompts = prompts;
        this.#api = api;
        this.#lock = new DeviceLock(store, (deviceId) => this.tellLock(deviceId), options.ticks);
        this.#linking = new Linking({
            store, prompts, ownerId: api.ownerId, waiting: options.onTerminalQuestion, changed: () => this.changed('link'),
        });
    }

    // Being reachable
    open() {
        this.#ready = true;
        this.refresh();
    }
    async stop() {
        this.#ready = false;
        this.#linking.end('cancelled');
        const live = [...this.#live];
        for (const { session } of live) session.bye('stopping');
        await this.#starting?.catch(() => {});
        const running = this.#running;
        this.#running = undefined;
        if (live.length) await Promise.race([
            Promise.all(live.map(({ pipe }) => pipe.closed)), new Promise((resolve) => setTimeout(resolve, GOODBYE_MS)),
        ]);
        await running?.stop();
        await this.#closing;
    }
    private get wanted() {
        return this.#ready && (this.#linking.active || (!remoteClosed(this.#store) && this.#store.linkedDevices().length > 0));
    }
    refresh() {
        for (const live of this.#live) this.tell(live);
        if (this.wanted) {
            this.#idleSince = undefined;
            if (!this.#running && !this.#starting && performance.now() >= this.#retryAt) void this.reach().catch(() => {});
        } else if (this.#running && !this.#starting && performance.now() - (this.#idleSince ??= performance.now()) >= GOODBYE_MS) {
            const running = this.#running;
            this.#running = undefined;
            this.#closing = running.stop().catch(() => {});
        }
    }
    private reach(): Promise<RunningHost> {
        if (this.#running) return Promise.resolve(this.#running);
        const mine = this.#starting ??= (async () => {
            await this.#closing;
            const secretKey = networkKey(this.#store);
            const { provider = (keys) => createIrohHostProvider({ ...keys, relayUrl: this.#options.relayUrl }) } = this.#options;
            try {
                this.#key ??= channelKey(this.#store);
                await this.#key;
                const chosen = provider({ secretKey, onRouteChange: (route) => { for (const { session } of this.#live) session.route(route); } });
                const running = await chosen.start();
                this.#failures = 0;
                this.#running = running;
                void this.listen(running, chosen.id);
                return running;
            } catch (error) {
                this.#retryAt = performance.now() + RETRY_MS[Math.min(this.#failures++, RETRY_MS.length - 1)]!;
                throw error;
            } finally {
                secretKey.fill(0);
            }
        })();
        void mine.catch(() => {}).then(() => { if (this.#starting === mine) this.#starting = undefined; });
        return mine;
    }
    private async listen(running: RunningHost, provider: Route['provider']) {
        try {
            for await (const pipe of running.pipes) {
                if (this.#handshakes >= MAX_HANDSHAKES) {
                    pipe.close();
                    continue;
                }
                this.#handshakes++;
                void this.greet(pipe, provider).finally(() => this.#handshakes--);
            }
        } finally {
            if (this.#running === running) this.#running = undefined;
        }
    }
    private async greet(pipe: MessagePipe, provider: Route['provider']) {
        let visitor: Visitor;
        try {
            visitor = await answer(pipe, { provider, key: await this.#key!, now: () => this.#store.now(), timeoutMs: this.#options.handshakeMs });
        } catch {
            // Wrong key, wrong version, changed on the way or too slow. Nothing is said about which.
            return pipe.close();
        }
        if (!this.#ready) return visitor.pipe.close();
        // Both end by themselves, so strangers in here still count as handshakes.
        if (visitor.purpose === 'link') await this.#linking.receive(visitor);
        else await this.serve(visitor);
    }

    // One connection
    private async serve({ pipe, peerKey, hash, signature }: Extract<Visitor, { purpose: 'connect' }>) {
        const store = this.#store;
        const away = async (reason: ByeReason) => {
            await inTime(pipe.send(encodeFrame({ type: 'bye', reason }))).catch(() => {});
            pipe.close();
        };
        const readingKey = toBase64Url(peerKey);
        const others = () => [...this.#live].filter((item) => item.readingKey === readingKey);
        // A reloaded page leaves its old connection behind for up to 20 seconds. Clear those out before the
        // limit is reached, and wait for it only when there is no room at all.
        const open = others().length;
        if (open >= MAX_CONNECTIONS_PER_DEVICE / 2) {
            const cleared = Promise.all(others().map(async ({ session }) => await session.answers(STILL_THERE_MS) || session.end()));
            if (open >= MAX_CONNECTIONS_PER_DEVICE) await cleared;
        }
        let device: LinkedDeviceRecord | undefined;
        try {
            const closed = remoteClosed(store);
            device = store.linkedDevices().find((item) => item.readingKey === readingKey);
            if (closed) return away(closed);
            // The right reading key without the browser it belongs to is a stolen one.
            if (!device || !isSignedBy(device.sendingKey, connectBytes(hash), signature)) return away('removed');
        } catch {
            return away('stopping');
        }
        const { deviceId, generation } = device;
        if (others().length >= MAX_CONNECTIONS_PER_DEVICE) return away('too_many_connections');

        const { hostName, hostGeneration, paused } = store.getHostState();
        const caller: Caller = {
            kind: 'device', deviceId,
            access: () => {
                const now = store.linkedDevice(deviceId);
                if (!now || now.generation !== generation || remoteClosed(store)) return;
                const { agentIds, approvals, lockReading } = now;
                return { agentIds, approvals, lockReading, unlocked: this.#lock.isUnlocked(now), needsSetup: !now.method };
            },
        };
        const client = this.#api.connect(caller);
        const challenges = this.#lock.challenges(deviceId);
        const lock = this.#lock.state(device);
        const session: HostSession = new HostSession(pipe, { hostName, deviceId, deviceGeneration: generation, lock, approvals: device.approvals, paused }, {
            request: async ({ method, path, body, proof, approval, signal }) => {
                if (body !== undefined && Buffer.byteLength(JSON.stringify(body)) > bodyLimit(method, path.split('?')[0]!))
                    return { status: 413, body: { code: 'too_large', message: linkErrorText('too_large') } };
                try {
                    const now = store.linkedDevice(deviceId);
                    const signed = !!now && await isSigned(store, toBase64Url((await this.#key!).publicKey), now, { method, path, body }, proof);
                    const approved = challenges.wasApproved(approval, await hashRequest(method, path, body));
                    const result = await client.request({ method, path, body, signal, proven: { signed, approved } });
                    const after = store.linkedDevice(deviceId);
                    if (signed && result.status === 200 && after && SENDS.has(matchAction(method, path, body)?.name) &&
                        this.#lock.isUnlocked(after)) this.#lock.extend(deviceId);
                    if (after && store.now() - (after.lastUsedAt ?? 0) > 60_000) store.touchLinkedDevice(deviceId);
                    return result;
                } catch {
                    return { status: 409, body: { code: 'protocol_error', message: linkErrorText('protocol_error') } };
                }
            },
            subscribe: (after, send) => {
                try {
                    return client.subscribe({ send, end: () => session.bye('stopping') }, after);
                } catch {
                    session.bye('stopping');
                    return () => {};
                }
            },
            challenge: (purpose) => challenges.ask(purpose),
            answer: (challengeId, reply) => challenges.answer(challengeId, reply),
            ended: () => {
                untrack();
                client.close();
                this.#live.delete(live);
                this.changed('devices');
            },
        });
        const live: Live = { session, pipe, deviceId, readingKey, told: news(lock) };
        const untrack = this.#authority.trackSession({ deviceId, generation, hostGeneration, close: (reason) => session.bye(reason) });
        this.#live.add(live);
        store.touchLinkedDevice(deviceId);
        this.changed('devices');
    }
    private tell(live: Live) {
        const device = this.#store.linkedDevice(live.deviceId);
        if (!device) return;
        const lock = this.#lock.state(device);
        const text = news(lock);
        if (text === live.told) return;
        live.told = text;
        live.session.lock(lock);
    }
    private tellLock(deviceId: string) {
        for (const live of this.#live) if (live.deviceId === deviceId) this.tell(live);
        this.changed('devices');
    }
    sleeping() {
        for (const { session } of this.#live) void session.sleeping();
    }

    // What the host's own screens ask for
    private changed(what: 'link' | 'devices') {
        for (const listener of this.#listeners) listener(what);
    }
    onChange(listener: (what: 'link' | 'devices') => void) {
        this.#listeners.add(listener);
        return () => void this.#listeners.delete(listener);
    }
    status() {
        return this.#linking.status;
    }
    async start(): Promise<LinkStatus> {
        this.#store.requireEnabled();
        if (!this.#ready) throw new LinkError('offer_unavailable');
        this.#linking.end('cancelled');
        const running = await this.reach().catch(() => {
            throw new LinkError('host_unreachable', this.#store.getHostState().hostName);
        });
        return this.#linking.offer(running.route);
    }
    cancel() {
        this.#linking.end('cancelled');
        return this.status();
    }
    devices() {
        return this.#store.linkedDevices().map((device) => this.describe(device));
    }
    private describe(device: LinkedDeviceRecord): LinkedDevice {
        const { deviceId, name, agentIds, approvals, lockReading, linkedAt, lastUsedAt } = device;
        return {
            deviceId, name, agentIds, approvals, lockReading, linkedAt, ...(lastUsedAt !== undefined && { lastUsedAt }),
            blocked: this.#lock.state(device).state === 'blocked',
            connected: [...this.#live].some((live) => live.deviceId === deviceId),
        };
    }
    private device(deviceId: string) {
        const device = this.#store.linkedDevice(deviceId);
        if (!device) throw Error('not_found');
        return device;
    }
    async change(deviceId: string, change: LinkedDeviceChange) {
        const before = this.device(deviceId);
        if (change.approvals && !before.approvals && !await askOnHost(
            { prompts: this.#prompts, store: this.#store, waiting: this.#options.onTerminalQuestion }, {
                kind: 'device_approvals', title: `Let “${before.name}” approve?`,
                message: 'It can then agree to what your agents ask, with a fresh passkey each time.', confirm: 'Allow', cancel: 'Cancel',
            }, AbortSignal.timeout(5 * 60_000))) return this.describe(this.device(deviceId));
        const { agentIds, approvals, lockReading } = change;
        this.#store.changeLinkedDevice(deviceId, (device) => {
            if (agentIds) device.agentIds = [...new Set(agentIds)];
            if (approvals !== undefined) device.approvals = approvals;
            if (lockReading !== undefined) device.lockReading = lockReading;
            device.generation++;
        });
        this.#authority.refreshSessions();
        this.changed('devices');
        return this.describe(this.device(deviceId));
    }
    allowAgain(deviceId: string) {
        if (this.#lock.state(this.device(deviceId)).state === 'blocked') {
            this.#store.changeLinkedDevice(deviceId, (device) => {
                device.wrongPins = 0;
                delete device.method;
                // Whoever holds it chooses a new way to unlock, so approving has to be turned on again here.
                device.approvals = false;
            });
            this.#lock.lock(deviceId);
            this.tellLock(deviceId);
        }
        return this.describe(this.device(deviceId));
    }
}
