/**
 * A computer running agents, all inside this process: it links devices, locks, blocks, sleeps and
 * answers. It uses the real frames and the real table of actions, over a provider with faults on command.
 *
 * NOT SECURE, on purpose. There is no encryption, and the passkey step accepts anything.
 */
import { AsyncQueue } from '../src/queue.ts';
import {
    CHALLENGE_MS, encodeFrame, encodeLinkMessage, hashRequest, isLinkedDeviceChange, LINK_OFFER_MS, linkErrorText, parseLinkFromDevice, parseLinkFromHost,
    PIN_TRIES, toBase64Url, UNLOCK_MS,
    type ApiEvent, type ByeReason, type Caller, type ChallengeAnswer, type ChallengePurpose, type ChallengeRefusal, type DeviceProvider,
    type HostPrompt, type InstallPlan, type InstallState, type LinkAttempt, type LinkedAccess, type LinkedDevice, type LinkedDeviceChange, type LinkOffer,
    type LinkOutcome, type LinkStatus, type LockState, type MatchedAction, type MessagePipe, type ProofRequest, type RunningHost,
    type SavedLink, type SendingKey, type SendProof, type AgentInstaller,
} from '../src/contract/index.ts';
import { isEasyPin } from '../src/secure/pin.ts';
import { HostSession } from '../src/session/index.ts';
import { MemoryNetwork } from './memory.ts';
import { PretendAgents, type PretendAgentsOptions, type PretendRequest } from './pretend-agents.ts';

const encoder = new TextEncoder();
const random = (bytes: number) => toBase64Url(crypto.getRandomValues(new Uint8Array(bytes)));
const hash = async (text: string) => new Uint8Array(await crypto.subtle.digest('SHA-256', encoder.encode(text)));
/** Has the right shape and the right order. The real one also covers the handshake. */
async function sixDigits(...parts: string[]) {
    const digits = String(new DataView((await hash(parts.join('|'))).buffer).getUint32(0) % 1_000_000).padStart(6, '0');
    return digits.slice(0, 3) + ' ' + digits.slice(3);
}
const fromBase64Url = (text: string) => Uint8Array.from(atob(text.replaceAll('-', '+').replaceAll('_', '/')), (c) => c.charCodeAt(0));
const signing = { name: 'ECDSA', hash: 'SHA-256' };
const signed = async (proof: Omit<SendProof, 'signature'>, request: Pick<ProofRequest, 'method' | 'path' | 'body'>) => encoder.encode(JSON.stringify([
    proof.nonce, proof.timestamp, proof.hostGeneration, proof.bindingGeneration, proof.deviceGeneration,
    await hashRequest(request.method, request.path, request.body),
]));

interface Device extends LinkedDevice {
    key: SendingKey;
    generation: number;
    method?: 'passkey' | 'pin';
    pin?: string;
    wrong: number;
    unlockedUntil: number;
}
interface OpenChallenge { deviceId: string; purpose: ChallengePurpose; endsAt: number }

export interface PretendConnectorOptions extends Omit<PretendAgentsOptions, 'host'> {
    network?: MemoryNetwork;
    installers?: AgentInstaller[];
    /** Draws the dialogs the Mac app would. Without it they stay open until `answerPrompt`. */
    dialog?: (prompt: HostPrompt) => Promise<boolean>;
    /** Shorter than the real times, for tests. */
    times?: Partial<Record<'offer' | 'unlock' | 'challenge', number>>;
}

export class PretendConnector {
    readonly network: MemoryNetwork;
    readonly agents: PretendAgents;
    readonly installers: AgentInstaller[];
    #devices = new Map<string, Device>();
    #sessions = new Map<HostSession, string>();
    #challenges = new Map<string, OpenChallenge>();
    #approved = new Map<string, { deviceId: string; request: string }>();
    #nonces = new Set<string>();
    #prompts = new Map<string, { prompt: HostPrompt; settle: (allow: boolean) => void }>();
    #installs = new Map<string, { state: InstallState; stop: AbortController }>();
    #link: LinkStatus = { phase: 'off' };
    #lockTimers = new Map<string, ReturnType<typeof setTimeout>>();
    #offerTimer?: ReturnType<typeof setTimeout>;
    #endAttempt?: (reason: 'cancelled' | 'offer_expired') => void;
    #running?: RunningHost;
    #asleep = false;
    #dialog: PretendConnectorOptions['dialog'];
    #times: Record<'offer' | 'unlock' | 'challenge', number>;
    constructor(options: PretendConnectorOptions = {}) {
        this.network = options.network ?? new MemoryNetwork();
        this.installers = options.installers ?? [];
        this.#dialog = options.dialog;
        this.#times = { offer: LINK_OFFER_MS, unlock: UNLOCK_MS, challenge: CHALLENGE_MS, ...options.times };
        this.agents = new PretendAgents({ ...options, host: (action, body) => this.#answer(action, body) });
    }
    get hostName() {
        return this.agents.hostName;
    }
    async start() {
        if (this.#running) return this;
        const running = this.#running = await this.network.host(this.hostName).start();
        void (async () => {
            for await (const pipe of running.pipes) void this.#receive(pipe).catch(() => pipe.close());
        })();
        return this;
    }
    async stop() {
        clearTimeout(this.#offerTimer);
        for (const timer of this.#lockTimers.values()) clearTimeout(timer);
        for (const session of this.#sessions.keys()) session.bye('stopping');
        for (const { stop } of this.#installs.values()) stop.abort();
        this.agents.stop();
        await this.#running?.stop();
        this.#running = undefined;
    }

    // What someone at the Mac can do.
    request(request: PretendRequest, from: 'window' | 'shell' = 'window') {
        return this.agents.request({ kind: 'owner', from }, request);
    }
    subscribe(after: number | undefined, send: (item: ApiEvent) => void, from: 'window' | 'shell' = 'window') {
        return this.agents.subscribe({ kind: 'owner', from }, after, send);
    }
    get link() {
        return this.#link;
    }
    /** What the OR3 server would list for this account. */
    offers(): LinkOffer[] {
        return this.#link.phase === 'waiting' ? [this.#link.offer] : [];
    }
    async startLink(): Promise<LinkOffer> {
        await this.start();
        this.cancelLink();
        const offer = { offerId: random(16), route: this.#running!.route, endsAt: Date.now() + this.#times.offer };
        this.#setLink({ phase: 'waiting', offer });
        this.#offerTimer = setTimeout(() => {
            this.#endAttempt?.('offer_expired');
            this.#setLink({ phase: 'ended', reason: 'offer_expired' });
        }, this.#times.offer);
        return offer;
    }
    cancelLink() {
        clearTimeout(this.#offerTimer);
        this.#endAttempt?.('cancelled');
        if (this.#link.phase === 'waiting' || this.#link.phase === 'code') this.#setLink({ phase: 'ended', reason: 'cancelled' });
    }
    prompts() {
        return [...this.#prompts.values()].map(({ prompt }) => prompt);
    }
    answerPrompt(allow: boolean, promptId = this.prompts()[0]?.id) {
        const entry = promptId ? this.#prompts.get(promptId) : undefined;
        if (!entry) return false;
        this.#prompts.delete(entry.prompt.id);
        entry.settle(allow);
        this.agents.changed('prompts');
        return true;
    }
    devices(): LinkedDevice[] {
        return [...this.#devices.values()].map(({ deviceId, name, agentIds, approvals, lockReading, blocked, linkedAt, lastUsedAt, method, unlockMinutes }) => ({
            unlockMethod: method, unlockMinutes,
            deviceId, name, agentIds, approvals, lockReading, blocked, linkedAt, lastUsedAt, connected: [...this.#sessions.values()].includes(deviceId),
        }));
    }
    change(deviceId: string, change: LinkedDeviceChange) {
        Object.assign(this.#device(deviceId), change);
        this.agents.reset();
        this.agents.changed('devices');
    }
    allowAgain(deviceId: string) {
        Object.assign(this.#device(deviceId), { blocked: false, wrong: 0, method: undefined, pin: undefined, unlockedUntil: 0, approvals: false });
        this.#tellLock(deviceId);
    }
    remove(deviceId: string) {
        this.#devices.delete(deviceId);
        this.#endSessions('removed', deviceId);
    }
    stopAll() {
        this.#devices.clear();
        this.#endSessions('removed');
    }

    // What can happen to it.
    /** Says so first, like the real one. With `quietly` it just stops answering. */
    async sleep({ quietly = false } = {}) {
        if (!quietly) await Promise.all([...this.#sessions.keys()].map((session) => session.sleeping()));
        this.#asleep = true;
        await new Promise((resolve) => setTimeout(resolve, 20));
        this.network.offline();
    }
    wake() {
        this.#asleep = false;
        this.network.offline(false);
    }
    get asleep() {
        return this.#asleep;
    }
    /** Ends every device's unlocked time now. */
    lockAll() {
        for (const device of this.#devices.values()) {
            device.unlockedUntil = 0;
            this.#tellLock(device.deviceId);
        }
    }
    block(deviceId = [...this.#devices.keys()][0]!) {
        Object.assign(this.#device(deviceId), { blocked: true, unlockedUntil: 0 });
        this.#tellLock(deviceId);
    }

    #device(deviceId: string) {
        const device = this.#devices.get(deviceId);
        if (!device) throw new Error('No such device.');
        return device;
    }
    #setLink(status: LinkStatus) {
        this.#link = status;
        this.agents.changed('link');
    }
    #endSessions(reason: ByeReason, only?: string) {
        for (const [session, deviceId] of this.#sessions) if (!only || deviceId === only) session.bye(reason);
        this.agents.changed('devices');
    }
    #ask(prompt: Omit<HostPrompt, 'id'>): Promise<boolean> {
        const full = { ...prompt, id: random(8) };
        const answered = new Promise<boolean>((settle) => this.#prompts.set(full.id, { prompt: full, settle }));
        this.agents.changed('prompts');
        void this.#dialog?.(full).then((allow) => this.answerPrompt(allow, full.id));
        return answered;
    }
    async #answer(action: MatchedAction, body: Record<string, unknown>): Promise<unknown> {
        const { agent = '', device = '', prompt = '' } = action.params;
        switch (action.name) {
            case 'linkStatus': return { link: this.#link, available: true };
            case 'startLink':
                await this.startLink();
                return { link: this.#link };
            case 'cancelLink':
                this.cancelLink();
                return { link: this.#link };
            case 'devices': return { devices: this.devices() };
            case 'changeDevice': {
                if (!isLinkedDeviceChange(body)) throw new Error('Not a change.');
                const allowed = !body.approvals || await this.#ask({
                    kind: 'device_approvals', title: `Let “${this.#device(device).name}” approve?`,
                    message: 'It can then agree to what your agents ask, after a fresh passkey each time.', confirm: 'Allow', cancel: 'Cancel',
                });
                if (allowed) this.change(device, body);
                return { device: this.devices().find((item) => item.deviceId === device) };
            }
            case 'allowDeviceAgain':
                this.allowAgain(device);
                return { device: this.devices().find((item) => item.deviceId === device) };
            case 'removeDevice': return this.remove(device);
            case 'stopAllRemote': return this.stopAll();
            case 'prompts': return { prompts: this.prompts() };
            case 'answerPrompt':
                this.answerPrompt(body.allow === true, prompt);
                return;
            case 'installs': return { installs: [...this.#installs.values()].map(({ state }) => state) };
            case 'install': return { install: this.#install(String(body.agentKey)) };
            case 'cancelInstall':
                this.#installs.get(agent)?.stop.abort();
                this.#installs.delete(agent);
                this.agents.changed('installs');
                return { installs: [...this.#installs.values()].map(({ state }) => state) };
        }
        throw new Error('Not here.');
    }
    #install(agentKey: string): InstallState {
        const installer = this.installers.find((item) => item.agentKey === agentKey);
        if (!installer) throw new Error('No installer.');
        const run = {
            stop: new AbortController(),
            state: { agentKey, phase: 'checking', sentence: 'Checking what is already here.', canCancel: true } as InstallState,
        };
        this.#installs.set(agentKey, run);
        const set = (state: Omit<InstallState, 'agentKey' | 'canCancel'> & { canCancel?: boolean }) => {
            if (this.#installs.get(agentKey) !== run) return;
            run.state = { canCancel: true, ...state, agentKey };
            this.agents.changed('installs');
        };
        void (async () => {
            try {
                const plan: InstallPlan | undefined = await installer.plan(run.stop.signal);
                if (plan && !await this.#ask({
                    kind: 'install', title: `Install ${plan.what}?`, message: `${plan.what}, from ${plan.from}.`, confirm: 'Install', cancel: 'Cancel',
                })) {
                    this.#installs.delete(agentKey);
                    return this.agents.changed('installs');
                }
                if (plan) await installer.install(plan, set, run.stop.signal);
                this.agents.installed.add(agentKey);
                this.agents.reset();
            } catch (error) {
                if (!run.stop.signal.aborted) set({ phase: 'failed', sentence: (error as Error).message, canCancel: false });
            }
        })();
        this.agents.changed('installs');
        return run.state;
    }

    /** The first message says which kind of visitor this is. The real one learns it from the handshake. */
    async #receive(pipe: MessagePipe) {
        const reader = pipe.messages[Symbol.asyncIterator]();
        const first = await reader.next();
        if (first.done) return;
        const hello = new TextDecoder().decode(first.value);
        if (hello.startsWith('device ')) return this.#serve(pipe, reader, hello.slice(7));
        await this.#linkDevice(pipe, reader, parseLinkFromDevice(first.value));
    }
    async #linkDevice(pipe: MessagePipe, reader: AsyncIterator<Uint8Array>, hello: ReturnType<typeof parseLinkFromDevice>) {
        const end = async (reason: 'link_refused' | 'offer_expired' | 'offer_unavailable') => {
            await pipe.send(encodeLinkMessage({ type: 'link.result', allowed: false, reason })).catch(() => {});
            pipe.close();
        };
        const status = this.#link;
        if (hello.type !== 'link.hello' || status.phase !== 'waiting' || status.offer.offerId !== hello.offerId) return end('offer_unavailable');
        const nonce = random(32);
        await pipe.send(encodeLinkMessage({ type: 'link.commit', commitment: toBase64Url(await hash(nonce)) }));
        const second = await reader.next();
        const theirs = second.done ? undefined : parseLinkFromDevice(second.value);
        if (theirs?.type !== 'link.nonce') return pipe.close();
        await pipe.send(encodeLinkMessage({ type: 'link.reveal', nonce, hostName: this.hostName }));
        const code = await sixDigits(hello.offerId, nonce, theirs.nonce, hello.deviceName);
        this.#setLink({ phase: 'code', offerId: hello.offerId, deviceName: hello.deviceName, code, endsAt: status.offer.endsAt });
        const allowed = await Promise.race([
            this.#ask({
                kind: 'allow_device', title: `Let “${hello.deviceName}” chat with your agents?`, message: code, confirm: 'Allow', cancel: 'Cancel',
                expiresAt: status.offer.endsAt,
            }),
            new Promise<'cancelled' | 'offer_expired'>((resolve) => (this.#endAttempt = resolve)),
            pipe.closed.then(() => 'cancelled' as const),
            reader.next().then(() => 'cancelled' as const),
        ]);
        this.#endAttempt = undefined;
        clearTimeout(this.#offerTimer);
        for (const { prompt } of [...this.#prompts.values()]) if (prompt.kind === 'allow_device') this.answerPrompt(false, prompt.id);
        if (allowed !== true) {
            const reason = allowed === 'offer_expired' ? 'offer_expired' : 'link_refused';
            this.#setLink({ phase: 'ended', reason: allowed || reason });
            return end(reason);
        }
        const device: Device = {
            deviceId: 'device-' + random(6), name: hello.deviceName, agentIds: this.agents.bindings.map((item) => item.id), approvals: false,
            lockReading: false, blocked: false, linkedAt: Date.now(), connected: false, key: hello.sendingKey, generation: 1, wrong: 0, unlockedUntil: 0,
        };
        this.#devices.set(device.deviceId, device);
        this.#setLink({ phase: 'done', deviceId: device.deviceId, deviceName: device.name });
        this.agents.changed('devices');
        await pipe.send(encodeLinkMessage({ type: 'link.result', allowed: true, deviceId: device.deviceId }));
        pipe.close();
    }

    #lock(device: Device): LockState {
        const { method, blocked, unlockedUntil: until, wrong } = device;
        const remainingMs = until - Date.now();
        if (blocked) return { state: 'blocked' };
        if (!method) return { state: 'setup' };
        if (remainingMs > 0) return { state: 'unlocked', method, until, remainingMs };
        return { state: 'locked', method, ...(method === 'pin' && wrong ? { triesLeft: PIN_TRIES - wrong } : {}) };
    }
    #tellLock(deviceId: string) {
        const device = this.#devices.get(deviceId);
        if (!device) return;
        for (const [session, id] of this.#sessions) if (id === deviceId) session.lock(this.#lock(device));
        this.agents.changed('devices');
    }
    #unlock(device: Device) {
        device.unlockedUntil = Date.now() + this.#times.unlock;
        device.wrong = 0;
        clearTimeout(this.#lockTimers.get(device.deviceId));
        this.#lockTimers.set(device.deviceId, setTimeout(() => this.#tellLock(device.deviceId), this.#times.unlock + 5));
        this.#tellLock(device.deviceId);
    }
    async #serve(pipe: MessagePipe, reader: AsyncIterator<Uint8Array>, deviceId: string) {
        const device = this.#devices.get(deviceId);
        if (!device) {
            await pipe.send(encodeFrame({ type: 'bye', reason: 'removed' }));
            return pipe.close();
        }
        // The rest of the pipe, without the first message that was already read.
        const messages: AsyncIterable<Uint8Array> = { [Symbol.asyncIterator]: () => reader };
        const rest: MessagePipe = { send: (message) => pipe.send(message), messages, closed: pipe.closed, close: () => pipe.close() };
        const caller: Caller = {
            kind: 'device', deviceId,
            access: () => {
                const current = this.#devices.get(deviceId);
                return current && {
                    agentIds: current.agentIds, approvals: current.approvals, lockReading: current.lockReading,
                    unlocked: this.#lock(current).state === 'unlocked', needsSetup: !current.method,
                };
            },
        };
        const session: HostSession = new HostSession(rest, {
            hostName: this.hostName, deviceId, deviceGeneration: device.generation, approvals: device.approvals, paused: false,
            lock: this.#lock(device), ...(device.lockReading && { lockReading: true as const }),
        }, {
            request: async ({ method, path, body, proof, approval }) => {
                const current = this.#devices.get(deviceId);
                const request = await hashRequest(method, path, body);
                const agreed = approval ? this.#approved.get(approval) : undefined;
                if (approval) this.#approved.delete(approval);
                const proven = {
                    signed: !!current && !!proof && await this.#isSigned(current, proof, { method, path, body }),
                    approved: agreed?.deviceId === deviceId && agreed.request === request,
                };
                const answer = await this.agents.request(caller, { method, path, body, proven });
                if (current) current.lastUsedAt = Date.now();
                if (current && proven.signed && answer.status === 200 && this.#lock(current).state === 'unlocked') this.#unlock(current);
                return answer;
            },
            subscribe: (after, send) => {
                const queue = new AsyncQueue<ApiEvent>();
                void (async () => {
                    for await (const item of queue) await send(item);
                })();
                const stop = this.agents.subscribe(caller, after, (item) => queue.push(item));
                return () => {
                    stop();
                    queue.end(true);
                };
            },
            challenge: async (purpose) => this.#challenge(deviceId, purpose),
            answer: async (challengeId, answer) => this.#check(deviceId, challengeId, answer),
            ended: () => {
                this.#sessions.delete(session);
                this.agents.changed('devices');
            },
        });
        this.#sessions.set(session, deviceId);
        this.agents.changed('devices');
    }
    async #isSigned(device: Device, proof: SendProof, request: Pick<ProofRequest, 'method' | 'path' | 'body'>) {
        if (this.#nonces.has(proof.nonce) || proof.deviceGeneration !== device.generation) return false;
        this.#nonces.add(proof.nonce);
        const key = await crypto.subtle.importKey('spki', fromBase64Url(device.key.spki), { name: 'ECDSA', namedCurve: 'P-256' }, false, ['verify']);
        return crypto.subtle.verify(signing, key, fromBase64Url(proof.signature), await signed(proof, request));
    }
    #challenge(deviceId: string, purpose: ChallengePurpose) {
        const device = this.#devices.get(deviceId);
        const lock = device && this.#lock(device);
        if (!device || lock?.state === 'blocked') return 'blocked' as const;
        if (purpose.purpose === 'setup' ? !!device.method : !device.method) return 'setup_required' as const;
        if (purpose.purpose === 'approve') {
            if (!device.approvals) return 'approvals_off' as const;
            if (device.method !== 'passkey') return 'passkey_required' as const;
        }
        const challengeId = random(16);
        this.#challenges.set(challengeId, { deviceId, purpose, endsAt: Date.now() + this.#times.challenge });
        const options = purpose.purpose === 'setup' || device.method === 'passkey' ? { pretend: true, challenge: random(32) } : undefined;
        return { challengeId, expiresInMs: this.#times.challenge, ...(options && { options }) };
    }
    #check(deviceId: string, challengeId: string, answer: ChallengeAnswer): { approval?: string } | ChallengeRefusal {
        const open = this.#challenges.get(challengeId);
        this.#challenges.delete(challengeId);
        const device = this.#devices.get(deviceId);
        if (!device || device.blocked) return 'blocked';
        if (!open || open.deviceId !== deviceId || open.endsAt <= Date.now()) return 'challenge_expired';
        // Only the real Mac app has macOS to ask.
        if (answer.kind === 'mac') return 'not_confirmed';
        if (open.purpose.purpose === 'setup') {
            if (answer.kind === 'pin' && isEasyPin(answer.pin)) return 'pin_too_easy';
            device.method = answer.kind;
            device.pin = answer.kind === 'pin' ? answer.pin : undefined;
            this.#unlock(device);
            return {};
        }
        if (answer.kind !== device.method) return answer.kind === 'pin' ? 'passkey_required' : 'passkey_failed';
        if (answer.kind === 'pin' && answer.pin !== device.pin) {
            device.blocked = ++device.wrong >= PIN_TRIES;
            this.#tellLock(deviceId);
            return device.blocked ? 'blocked' : 'wrong_pin';
        }
        if (open.purpose.purpose === 'approve') {
            const approval = random(16);
            this.#approved.set(approval, { deviceId, request: open.purpose.request });
            return { approval };
        }
        this.#unlock(device);
        return {};
    }

    /** The other device's side. Each call is a different browser. */
    device(): LinkedAccess {
        return new PretendDevice(this.network.device);
    }
}

class PretendDevice implements LinkedAccess {
    #provider: DeviceProvider;
    #keys?: Promise<CryptoKeyPair>;
    #saved?: SavedLink;
    constructor(provider: DeviceProvider) {
        this.#provider = provider;
    }
    async saved() {
        return this.#saved;
    }
    async saveRoute(route: SavedLink['route']) {
        if (this.#saved) this.#saved = { ...this.#saved, route };
    }
    async forget() {
        this.#saved = undefined;
        this.#keys = undefined;
    }
    #key() {
        return this.#keys ??= crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign', 'verify']);
    }
    async prove({ method, path, body, deviceGeneration }: ProofRequest): Promise<SendProof> {
        const generations = body as { hostGeneration?: number; bindingGeneration?: number } | undefined;
        const proof = {
            nonce: random(16), timestamp: Date.now(), hostGeneration: generations?.hostGeneration ?? 1,
            bindingGeneration: generations?.bindingGeneration ?? 1, deviceGeneration,
        };
        const { privateKey } = await this.#key();
        const signature = await crypto.subtle.sign(signing, privateKey, await signed(proof, { method, path, body }));
        return { ...proof, signature: toBase64Url(new Uint8Array(signature)) };
    }
    async open(link: SavedLink, signal: AbortSignal) {
        const pipe = await this.#provider.connect(link.route, signal);
        await pipe.send(encoder.encode('device ' + link.deviceId));
        return pipe;
    }
    link(offer: LinkOffer, name: string): LinkAttempt {
        const stop = new AbortController();
        let showCode!: (code: string) => void;
        let noCode!: (error: Error) => void;
        const code = new Promise<string>((resolve, reject) => {
            showCode = resolve;
            noCode = reject;
        });
        code.catch(() => {});
        const run = async (): Promise<LinkOutcome> => {
            let pipe: MessagePipe | undefined;
            const cancelled = new Promise<undefined>((resolve) => stop.signal.addEventListener('abort', () => {
                void pipe?.send(encodeLinkMessage({ type: 'link.cancel' })).catch(() => {}).then(() => pipe?.close());
                resolve(undefined);
            }, { once: true }));
            try {
                pipe = await this.#provider.connect(offer.route, stop.signal);
                const reader = pipe.messages[Symbol.asyncIterator]();
                const next = async () => {
                    const message = await Promise.race([reader.next(), cancelled]);
                    if (!message || message.done) throw new Error('ended');
                    return parseLinkFromHost(message.value);
                };
                const spki = toBase64Url(new Uint8Array(await crypto.subtle.exportKey('spki', (await this.#key()).publicKey)));
                await pipe.send(encodeLinkMessage({ type: 'link.hello', offerId: offer.offerId, deviceName: name, sendingKey: { algorithm: 'p256', spki } }));
                const commit = await next();
                if (commit.type === 'link.result' && !commit.allowed) return { allowed: false, reason: commit.reason };
                if (commit.type !== 'link.commit') throw new Error('out of order');
                const nonce = random(32);
                await pipe.send(encodeLinkMessage({ type: 'link.nonce', nonce }));
                const reveal = await next();
                if (reveal.type !== 'link.reveal') throw new Error('out of order');
                if (toBase64Url(await hash(reveal.nonce)) !== commit.commitment) return { allowed: false, reason: 'code_mismatch' };
                showCode(await sixDigits(offer.offerId, reveal.nonce, nonce, name));
                const result = await next();
                if (result.type !== 'link.result') throw new Error('out of order');
                if (!result.allowed) return { allowed: false, reason: result.reason };
                this.#saved = { deviceId: result.deviceId, hostName: reveal.hostName, route: offer.route, linkedAt: Date.now() };
                return { allowed: true, link: this.#saved };
            } catch {
                return { allowed: false, reason: stop.signal.aborted ? 'cancelled' : 'offer_unavailable' };
            } finally {
                noCode(new Error(linkErrorText('offer_unavailable')));
                if (!stop.signal.aborted) pipe?.close();
            }
        };
        return { code, outcome: run(), cancel: () => stop.abort() };
    }
}
