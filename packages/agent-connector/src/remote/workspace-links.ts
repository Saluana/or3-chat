/** Workspace and agent links share the approved device protocol, never devices or dispatch. */
import {
    encodeFrame, MAX_CONNECTIONS_PER_DEVICE, parseFrameFromDevice, toBase64Url,
    type FrameFromHost, type MessagePipe, type Route,
} from '../../../agent-link/src/contract/index.ts';
import { admittedOrigin } from '../../../agent-link/src/contract/hosted.ts';
import { answer } from '../../../agent-link/src/secure/channel.ts';
import type { StaticKey } from '../../../agent-link/src/secure/noise.ts';
import { connectBytes } from '../../../agent-link/src/secure/proof.ts';
import { HostPrompts } from '../server/host-prompts.ts';
import type { JournalStore, LinkedDeviceRecord } from '../storage/index.ts';
import { DeviceLock } from './device-lock.ts';
import { Linking, inTime } from './linking.ts';
import { isSignedBy } from './signed-send.ts';

interface Owner {
    workspaceOrigin: string;
    deviceId: string;
    activity(): void;
    signal: AbortSignal;
}
interface Options {
    store: JournalStore;
    lock: DeviceLock;
    key: StaticKey;
    origin: string;
    validate(grant: string): Promise<{ session: string; expiresAt: number; origin?: string }>;
    active(): boolean;
    serve(pipe: MessagePipe, owner: Owner): Promise<void>;
}

export class WorkspaceLinks {
    readonly #options: Options;
    readonly #prompts = new HostPrompts(() => {});
    readonly #pairing: Linking;
    readonly #lock: DeviceLock;
    readonly #connections = new Map<AbortController, string>();
    readonly #sessions = new Map<AbortController, string>();
    #closed = false;
    constructor(options: Options) {
        this.#options = options;
        const { store, origin } = options;
        this.#lock = options.lock;
        this.#prompts.attach();
        this.#pairing = new Linking({
            store, prompts: this.#prompts, ownerId: store.getHostState().hostId,
            server: () => origin, changed: () => {},
        });
    }
    get approval() {
        const prompt = this.#prompts.list().at(0);
        const status = this.#pairing.status;
        return prompt && status.phase === 'code'
            ? { id: prompt.id, code: status.code, name: status.deviceName } : undefined;
    }
    decide(id: string, yes: boolean) {
        if (!this.#closed && this.#options.active()) this.#prompts.answer(id, yes);
    }
    offer(route: Route) {
        if (!this.#closed && !this.#pairing.active) this.#pairing.offer(route);
    }
    get pending() {
        const status = this.#pairing.status;
        return status.phase === 'waiting' ? status.offer : undefined;
    }
    get sessions() {
        return [...new Set(this.#sessions.values())];
    }
    expire(sessions: string[]) {
        for (const [stop, session] of this.#sessions) {
            if (!sessions.includes(session)) continue;
            const device = this.#connections.get(stop);
            if (device) this.#lock.lock(device);
            stop.abort();
        }
    }
    revoke(id: string) {
        for (const [stop, device] of this.#connections) if (device === id) stop.abort();
        this.#lock.lock(id);
        this.#options.store.removeLinkedDevice(id);
    }
    close() {
        this.#closed = true;
        this.#pairing.end('cancelled');
        this.#prompts.close();
        for (const stop of this.#connections.keys()) stop.abort();
    }
    async receive(raw: MessagePipe) {
        const { store, key, origin, active, serve } = this.#options;
        const stop = new AbortController();
        let timer: NodeJS.Timeout | undefined, expiry: NodeJS.Timeout | undefined;
        this.#connections.set(stop, '');
        stop.signal.addEventListener('abort', () => raw.close(), { once: true });
        void raw.closed.then(() => stop.abort());
        const available = () => !this.#closed && active() && !stop.signal.aborted;
        try {
            if (!available()) return;
            const visitor = await answer(raw, { provider: 'workspace-iroh', key, now: store.now });
            if (!available()) return;
            // A relay is only a route. Even a direct connection must present a
            // fresh cloud session grant inside the pinned channel.
            const iterator = visitor.pipe.messages[Symbol.asyncIterator]();
            const proof = await inTime(iterator.next(), 10_000);
            if (proof.done || proof.value.length !== 43) return;
            const grant = new TextDecoder().decode(proof.value);
            if (!/^[\w-]{43}$/.test(grant)) return;
            const admission = await this.#options.validate(grant);
            const { session, expiresAt } = admission;
            const site = admittedOrigin(origin, admission.origin);
            if (!site || !available() || !/^[\w-]{43}$/.test(session) ||
                !Number.isSafeInteger(expiresAt) || expiresAt <= store.now()) return;
            this.#sessions.set(stop, session);
            expiry = setTimeout(() => this.expire([session]), expiresAt - store.now());
            if (visitor.purpose === 'link') {
                if (visitor.origin === site) {
                    await this.#pairing.receive(visitor, iterator);
                    await raw.closed;
                }
                return;
            }
            const { pipe, hash, peerKey, signature } = visitor;
            const send = (frame: FrameFromHost) => pipe.send(encodeFrame(frame));
            const readingKey = toBase64Url(peerKey);
            const device = store.linkedDevices().find(item => item.readingKey === readingKey);
            if (!device || device.origin !== site || device.server !== origin || device.method?.kind === 'mac' ||
                !isSignedBy(device.sendingKey, connectBytes(hash), signature)) {
                return await send({ type: 'bye', reason: 'removed' });
            }
            const { deviceId, generation } = device;
            if ([...this.#connections.values()].filter(id => id === deviceId).length >= MAX_CONNECTIONS_PER_DEVICE)
                return await send({ type: 'bye', reason: 'too_many_connections' });
            this.#connections.set(stop, deviceId);
            const current = () => {
                if (!available() || expiresAt <= store.now()) return;
                const record = store.linkedDevice(deviceId);
                if (record?.generation === generation && record.origin === site) return record;
            };
            await send({ type: 'welcome', hostName: store.getHostState().hostName, deviceId,
                deviceGeneration: generation, lock: this.#lock.state(device), approvals: false, paused: false, lockReading: true });
            if (!this.#lock.isUnlocked(device)) {
                if (!await unlock(this.#lock, deviceId, iterator, current, send, stop.signal)) return;
            }

            const allowed = () => {
                const record = current();
                return record && this.#lock.isUnlocked(record);
            };
            const checkDeadline = () => {
                clearTimeout(timer);
                const record = current();
                const lock = record && this.#lock.state(record);
                if (lock?.state !== 'unlocked') return stop.abort();
                timer = setTimeout(checkDeadline, lock.remainingMs);
            };
            checkDeadline();
            if (!allowed()) return;
            // Continue the *same* ordered reader. Check deadlines even before timers run after system sleep.
            const gated: MessagePipe = {
                closed: pipe.closed, close: () => stop.abort(),
                send: async bytes => {
                    if (!allowed()) {
                        stop.abort();
                        throw Error('Workspace locked');
                    }
                    await pipe.send(bytes);
                },
                messages: {
                    async *[Symbol.asyncIterator]() {
                        for (;;) {
                            const next = await iterator.next();
                            if (next.done || !allowed()) return stop.abort();
                            yield next.value;
                        }
                    },
                },
            };
            await serve(gated, {
                deviceId, workspaceOrigin: site, signal: stop.signal,
                activity: () => { if (allowed()) this.#lock.extend(deviceId); },
            });
        } finally {
            clearTimeout(timer);
            clearTimeout(expiry);
            stop.abort();
            this.#sessions.delete(stop);
            this.#connections.delete(stop);
        }
    }
}

async function unlock(
    lock: DeviceLock, deviceId: string, iterator: AsyncIterator<Uint8Array>,
    current: () => LinkedDeviceRecord | undefined, send: (frame: FrameFromHost) => Promise<void>, signal: AbortSignal,
) {
    const challenges = lock.challenges(deviceId, async () => false, 'OR3 workspace');
    for (;;) {
        const next = await inTime(iterator.next(), 120_000);
        if (next.done || !current()) return false;
        const frame = parseFrameFromDevice(next.value);
        if (frame.type === 'challenge.ask' && frame.purpose !== 'approve') {
            const reply = await challenges.ask({ purpose: frame.purpose });
            if (typeof reply !== 'string') {
                await send({ type: 'challenge', id: frame.id, ...reply });
                continue;
            }
            await send({ type: 'challenge.result', id: frame.id, ok: false, reason: reply });
        } else if (frame.type === 'challenge.answer' && frame.answer.kind !== 'mac') {
            const reply = await challenges.answer(frame.challengeId, frame.answer, signal);
            await send(typeof reply === 'string'
                ? { type: 'challenge.result', id: frame.id, ok: false, reason: reply }
                : { type: 'challenge.result', id: frame.id, ok: true });
        } else return false;
        const record = current();
        if (!record) return false;
        const state = lock.state(record);
        await send({ type: 'lock', lock: state });
        if (state.state === 'unlocked') return true;
        if (state.state === 'blocked') return false;
    }
}
