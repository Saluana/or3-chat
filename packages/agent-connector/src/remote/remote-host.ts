/**
 * This computer, open to the devices linked to it. It is reachable only while it has to be: during a
 * link, or when access is on and at least one device is linked.
 */
import {
    encodeFrame, hashRequest, LinkError, linkErrorText, matchAction, MAX_CONNECTIONS_PER_DEVICE, toBase64Url, UNLOCK_MINUTES,
    type ActionName, type ApprovalQuestion, type ByeReason, type Caller, type HostProvider, type LinkedDevice, type LinkedDeviceChange, type LinkErrorCode, type LinkStatus, type LockState, type MessagePipe,
    type RequestMethod, type Route, type RunningHost,
} from '../../../agent-link/src/contract/index.ts';
import { createIrohHostProvider } from '../../../agent-link/src/providers/iroh/host.ts';
import { readRelaySetting } from '../../../agent-link/src/providers/iroh/route.ts';
import { createThisMacHost, type ThisMacHost } from '../../../agent-link/src/providers/this-mac/host.ts';
import { answer, type Visitor } from '../../../agent-link/src/secure/channel.ts';
import type { StaticKey } from '../../../agent-link/src/secure/noise.ts';
import { connectBytes } from '../../../agent-link/src/secure/proof.ts';
import { HostSession } from '../../../agent-link/src/session/index.ts';
import { bodyLimit, type AgentApi, type AgentApiOptions, type LinkControl } from '../server/agent-api.ts';
import { profileDisplayName } from '../catalog/reviewed-catalog.ts';
import type { HostPrompts } from '../server/host-prompts.ts';
import type { JournalStore, LinkedDeviceRecord } from '../storage/index.ts';
import { remoteClosed, type HostAuthority } from '../trust/index.ts';
import { DeviceLock } from './device-lock.ts';
import { channelKey, networkKey } from './host-keys.ts';
import { askOnHost } from './host-question.ts';
import { connectedAgents, inTime, Linking, linkSite } from './linking.ts';
import { MacQuestions } from './mac-questions.ts';
import { isSigned, isSignedBy } from './signed-send.ts';

/** Strangers who know the address can knock. This many at once, and no more. */
const MAX_HANDSHAKES = 16;
const RETRY_MS = [2_000, 5_000, 15_000, 60_000];
/** Only words that reach an agent restart the unlock period. A page can't stay unlocked by reading or renaming. */
const SENDS: ReadonlySet<ActionName | undefined> = new Set<ActionName>(['sendMessage', 'queueMessage', 'sendQueued', 'freshSession', 'resolveApproval']);
/** How long an open connection gets to show that its page is still there, when another one needs the room. */
const STILL_THERE_MS = 2_000;
/** Time for a last word to reach the devices before the door closes. */
const GOODBYE_MS = 1_000;
/** A reload comes back sooner than this. Signing out or closing the window doesn't, and locks. */
const WINDOW_GONE_MS = 10_000;

export interface RemoteHostOptions {
    /** The relay other devices meet this computer on. Without one, none can be linked. See `readRelaySetting`. */
    relayUrl?: string;
    windowGoneMs?: number;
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
    /** Where the Mac app's shell connects its workspace window. */
    readonly window: ThisMacHost;
    /** The shell may identify a chat only to a window that can already read it. */
    chatPipe(origin: string, threadId: string): number | undefined;
    /** The OR3 server this Mac uses, which names its relay. A relay given at the start wins. */
    relay(url: string | undefined, server?: string): void;
    start(): Promise<void>;
    /** The computer is about to sleep, or woke up. */
    power(state: 'sleeping' | 'awake'): void;
    stop(): Promise<void>;
}
export function createRemoteHost(options: RemoteHostOptions = {}): RemoteHost {
    let remote: Remote | undefined;
    const window = createThisMacHost();
    let relayUrl = readRelaySetting(options.relayUrl);
    const fixed = relayUrl !== undefined;
    return {
        window,
        chatPipe: (origin, threadId) => remote?.chatPipe(origin, threadId),
        link: (context) => (remote = new Remote(options, context, window, relayUrl)),
        relay(url, server) {
            if (!fixed) relayUrl = readRelaySetting(url);
            remote?.relay(relayUrl, server);
        },
        start: async () => remote?.open(),
        power: (state) => void (state === 'sleeping' ? remote?.sleeping() : remote?.awake()),
        stop: async () => remote?.stop(),
    };
}

const supportsApprovals = (device: LinkedDeviceRecord) => device.method?.kind === 'passkey' || device.method?.kind === 'mac';
const isRefused = ({ status, body }: { status: number; body: unknown }, code: LinkErrorCode) =>
    status === 403 && (body as { code?: string } | null)?.code === code;
/** The time left moves by itself. Only a new state, or a new end, is news. */
const news = (lock: LockState) => JSON.stringify(
    lock.state === 'unlocked' ? { ...lock, remainingMs: 0, until: Math.round(lock.until / 10_000) } : lock);
interface Live {
    session: HostSession; pipe: MessagePipe; deviceId: string; readingKey: string; told: string;
    chatPipe?(origin: string, bindingId: string): number | undefined;
}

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
    #failures = 0;
    #retryAt = 0;
    #idleSince?: number;
    #relayUrl?: string;
    #server?: string;
    #window: ThisMacHost;
    #windowRunning?: Promise<RunningHost>;
    #mac: MacQuestions;
    #gone = new Map<string, NodeJS.Timeout>();
    constructor(options: RemoteHostOptions, { store, authority, prompts, api }: Parameters<RemoteHost['link']>[0], window: ThisMacHost, relayUrl?: string) {
        this.#window = window;
        this.#relayUrl = relayUrl;
        this.#mac = new MacQuestions(prompts, () => store.now(), options.ticks ?? (() => performance.now()));
        this.#options = options;
        this.#store = store;
        this.#authority = authority;
        this.#prompts = prompts;
        this.#api = api;
        this.#lock = new DeviceLock(store, (deviceId) => this.tellLock(deviceId), options.ticks, (origin, signal) => this.#mac.unlock(origin, signal));
        this.#linking = new Linking({
            store, prompts, ownerId: api.ownerId, server: () => this.#server, waiting: options.onTerminalQuestion, changed: () => this.changed('link'),
        });
    }

    /** The first one has to be saved. A failure is not kept, so the next try can still succeed. */
    private ownKey() {
        return this.#key ??= channelKey(this.#store).catch((error) => {
            this.#key = undefined;
            throw error;
        });
    }

    // Being reachable
    open() {
        this.#ready = true;
        this.openWindow();
        this.refresh();
    }
    private openWindow() {
        if (this.#windowRunning) return;
        const mine = this.#windowRunning = (async () => {
            await this.ownKey();
            const running = await this.#window.start();
            void this.listen(running, this.#window.id);
            return running;
        })();
        mine.catch(() => { if (this.#windowRunning === mine) this.#windowRunning = undefined; });
    }
    /** Devices find the new one through their OR3 server, so their links stay. */
    relay(url: string | undefined, server?: string) {
        const moved = url !== this.#relayUrl;
        if (!moved && server === this.#server) return;
        this.#relayUrl = url;
        this.#server = server;
        this.#linking.end('cancelled');
        for (const { session, deviceId } of this.#live) {
            const device = this.#store.linkedDevice(deviceId);
            if (device && !this.belongs(device)) session.bye('other_server');
        }
        if (!moved) {
            this.changed('link');
            return this.refresh();
        }
        this.#failures = this.#retryAt = 0;
        const running = this.#running;
        this.#running = undefined;
        if (running) this.#closing = running.stop().catch(() => {});
        this.changed('link');
        this.refresh();
    }
    /** Linked through the OR3 server in use. The Mac app promises that switching ends the others until it switches back. */
    private belongs({ server }: LinkedDeviceRecord) {
        return !server || !this.#server || server === this.#server;
    }
    /** Other devices can be linked at all. */
    get available() {
        return this.#relayUrl !== undefined || this.#options.provider !== undefined;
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
        for (const timer of this.#gone.values()) clearTimeout(timer);
        await running?.stop();
        await (await this.#windowRunning?.catch(() => undefined))?.stop();
        this.#windowRunning = undefined;
        await this.#closing;
    }
    private get wanted() {
        return this.#ready && this.available && (this.#linking.active || (!remoteClosed(this.#store) &&
            this.#store.linkedDevices().some((device) => device.method?.kind !== 'mac' && this.belongs(device))));
    }
    refresh() {
        if (this.#ready) this.openWindow();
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
            const relayUrl = this.#relayUrl;
            if (!this.available) throw new LinkError('no_relay');
            const secretKey = networkKey(this.#store);
            const { provider = (keys) => createIrohHostProvider({ ...keys, relayUrl: relayUrl! }) } = this.#options;
            try {
                await this.ownKey();
                const chosen = provider({ secretKey, onRouteChange: (route) => { for (const { session } of this.#live) session.route(route); } });
                const running = await chosen.start();
                if (relayUrl !== this.#relayUrl) {
                    // It moved in the meantime.
                    await running.stop();
                    throw new LinkError('host_unreachable');
                }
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
        // Counted for each way in, so strangers can't keep this Mac's own window out.
        let handshakes = 0;
        try {
            for await (const pipe of running.pipes) {
                if (handshakes >= MAX_HANDSHAKES) {
                    pipe.close();
                    continue;
                }
                handshakes++;
                void this.greet(pipe, provider).finally(() => handshakes--);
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
        if (visitor.purpose === 'connect') return this.serve(visitor, provider, pipe);
        if (provider !== 'this-mac') return this.#linking.receive(visitor);
        await linkSite(visitor, pipe.origin, {
            store: this.#store, ownerId: this.#api.ownerId, mac: this.#mac, linked: () => {
                this.#authority.refreshSessions();
                this.changed('devices');
            },
        });
    }

    // One connection
    private async serve({ pipe, peerKey, hash, signature }: Extract<Visitor, { purpose: 'connect' }>, provider: Route['provider'], incoming: MessagePipe) {
        const site = incoming.origin;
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
            device = store.linkedDevices().find((item) => item.readingKey === readingKey);
            // The workspace window's key counts only inside that window, on the address it was allowed for.
            // Copied to another computer, or used from there, it opens nothing. The same the other way round.
            const isWindow = device?.method?.kind === 'mac';
            if (device && (isWindow !== (provider === 'this-mac') || (isWindow && device.origin !== site))) return away('removed');
            const closed = remoteClosed(store, device);
            if (closed) return away(closed);
            // The right reading key without the browser it belongs to is a stolen one.
            if (!device || !isSignedBy(device.sendingKey, connectBytes(hash), signature)) return away('removed');
            if (!this.belongs(device)) return away('other_server');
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
                if (!now || now.generation !== generation || remoteClosed(store, now)) return;
                const { lockReading } = now;
                const approvals = now.approvals && supportsApprovals(now);
                return { agentIds: this.agentsFor(now), approvals, lockReading, unlocked: this.#lock.isUnlocked(now), needsSetup: !now.method };
            },
        };
        const client = this.#api.connect(caller);
        const challenges = this.#lock.challenges(deviceId, (name, signal) => askOnHost(
            { prompts: this.#prompts, store, waiting: this.#options.onTerminalQuestion }, {
                kind: 'replace_pin', title: `Switch “${name}” to a passkey?`,
                message: 'The passkey will replace the PIN. Approvals will stay off.', confirm: 'Allow', cancel: 'Cancel',
            }, signal));
        const lock = this.#lock.state(device);
        const session: HostSession = new HostSession(pipe, { hostName, deviceId, deviceGeneration: generation, lock, approvals: device.approvals && supportsApprovals(device), paused, ...(device.lockReading && { lockReading: true as const }) }, {
            request: async ({ method, path, body, proof, approval, signal }) => {
                if (body !== undefined && Buffer.byteLength(JSON.stringify(body)) > bodyLimit(method, path.split('?')[0]!))
                    return { status: 413, body: { code: 'too_large', message: linkErrorText('too_large') } };
                try {
                    const now = store.linkedDevice(deviceId);
                    const signed = !!now && await isSigned(store, toBase64Url((await this.#key!).publicKey), now, { method, path, body }, proof);
                    const approved = challenges.wasApproved(approval, await hashRequest(method, path, body));
                    let result = await client.request({ method, path, body, signal, proven: { signed, approved } });
                    if (now?.method?.kind === 'mac' && signed && isRefused(result, 'passkey_required')) {
                        const refused = await this.askMacToApprove(now, method, path, body, signal);
                        result = refused ? { status: 403, body: { code: refused, message: linkErrorText(refused, hostName) } }
                            : await client.request({ method, path, body, signal, proven: { signed, approved: true } });
                    }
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
            answer: (challengeId, reply, signal) => challenges.answer(challengeId, reply, signal),
            ended: () => {
                untrack();
                this.#live.delete(live);
                if (provider === 'this-mac') this.windowLeft(deviceId);
                this.changed('devices');
            },
        });
        clearTimeout(this.#gone.get(deviceId));
        const live: Live = { session, pipe, deviceId, readingKey, told: news(lock) };
        if (provider === 'this-mac') live.chatPipe = (origin, bindingId) => {
            if (origin !== site) return;
            const access = caller.access();
            if (!access?.agentIds.includes(bindingId) || (access.lockReading && !access.unlocked)) return;
            return this.#window.idOf(incoming);
        };
        const untrack = this.#authority.trackSession({ deviceId, generation, hostGeneration, close: (reason) => session.bye(reason) });
        this.#live.add(live);
        store.touchLinkedDevice(deviceId);
        this.changed('devices');
    }
    chatPipe(origin: string, threadId: string) {
        if (!this.#ready) return;
        try {
            const thread = this.#store.getThread(this.#api.ownerId, threadId);
            if (thread.workspaceId !== this.#api.workspaceId) return;
            for (const live of this.#live) {
                const id = live.chatPipe?.(origin, thread.bindingId);
                if (id !== undefined) return id;
            }
        } catch { /* A deleted chat or unavailable store can't be shared. */ }
    }
    /** Signing out or closing the window locks it. */
    private windowLeft(deviceId: string) {
        clearTimeout(this.#gone.get(deviceId));
        const timer = setTimeout(() => {
            this.#gone.delete(deviceId);
            if (![...this.#live].some((live) => live.deviceId === deviceId)) this.#lock.lock(deviceId);
        }, this.#options.windowGoneMs ?? WINDOW_GONE_MS);
        timer.unref();
        this.#gone.set(deviceId, timer);
    }
    /** The words come from the approval this computer saved, never from the page. Undefined for a yes. */
    private async askMacToApprove(device: LinkedDeviceRecord, method: RequestMethod, path: string, body: unknown, signal: AbortSignal): Promise<LinkErrorCode | undefined> {
        const action = matchAction(method, path, body as Record<string, unknown>);
        // Typing yes is not the way to answer a request.
        if (action?.name !== 'resolveApproval') return 'answer_request';
        const asked = this.#store.getApproval(this.#api.ownerId, action.params.approval!);
        const option = asked.options.find(({ id }) => id === (body as { optionId?: unknown } | undefined)?.optionId);
        if (!option || asked.status !== 'pending') return 'not_confirmed';
        // Saying no gives nothing away.
        if (option.kind === 'deny') return;
        const question: ApprovalQuestion = {
            agent: profileDisplayName(this.#store.getBinding(this.#api.ownerId, asked.bindingId)),
            action: asked.action, target: asked.target, summary: asked.summary, choice: option.label,
        };
        const answer = this.#mac.approve(device.origin, question, signal);
        return !answer ? 'host_only' : await answer ? undefined : 'not_confirmed';
    }
    private agentsFor({ allAgents, agentIds }: LinkedDeviceRecord) {
        const live = connectedAgents(this.#store, this.#api.ownerId);
        if (allAgents) return live;
        const liveSet = new Set(live);
        return agentIds.filter((id) => liveSet.has(id));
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
    awake() {
        for (const { session } of this.#live) session.awake();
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
        if (!this.available) throw new LinkError('no_relay');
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
        const { deviceId, name, approvals, lockReading, linkedAt, lastUsedAt } = device;
        const agentIds = this.agentsFor(device);
        const isWindow = device.method?.kind === 'mac';
        return {
            deviceId, name, agentIds, approvals: approvals && supportsApprovals(device), lockReading,
            unlockMinutes: device.unlockMinutes ?? UNLOCK_MINUTES[0], unlockMethod: device.method?.kind,
            linkedAt, ...(lastUsedAt !== undefined && { lastUsedAt }), ...(isWindow && { thisMac: true as const }),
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
        if (change.approvals && !supportsApprovals(before)) return this.describe(before);
        if (change.approvals && !before.approvals && !await askOnHost(
            { prompts: this.#prompts, store: this.#store, waiting: this.#options.onTerminalQuestion }, {
                kind: 'device_approvals', title: `Let “${before.name}” approve?`,
                message: `It can then agree to what your agents ask, ${before.method?.kind === 'mac' ? 'and this Mac asks you' : 'with a fresh passkey'} each time.`, confirm: 'Allow', cancel: 'Cancel',
            }, AbortSignal.timeout(5 * 60_000))) return this.describe(this.device(deviceId));
        const { agentIds, approvals, lockReading, unlockMinutes } = change;
        this.#store.changeLinkedDevice(deviceId, (device) => {
            if (agentIds) {
                device.agentIds = [...new Set(agentIds)];
                delete device.allAgents;
            }
            if (approvals !== undefined) device.approvals = approvals && supportsApprovals(device);
            if (lockReading !== undefined) device.lockReading = lockReading;
            if (unlockMinutes !== undefined) device.unlockMinutes = unlockMinutes;
            if (agentIds || approvals !== undefined || lockReading !== undefined) device.generation++;
        });
        if (unlockMinutes !== undefined) this.#lock.shorten(deviceId, unlockMinutes);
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
