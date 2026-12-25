/** A real connector and real linked devices, both in this process, over a network that breaks on command. */
import { createHash, generateKeyPairSync, randomBytes, sign, type KeyObject } from 'node:crypto';
import type { TestContext } from 'node:test';
import type {
    ApiEvent, HostPrompt, LinkedAccess, LinkOffer, LockState, MessagePipe, PasskeyJson, RequestMethod, SavedLink, SendProof,
} from '../../../agent-link/src/contract/index.ts';
import { hashRequest } from '../../../agent-link/src/contract/index.ts';
import { createLinkedAccess } from '../../../agent-link/src/secure/linked-access.ts';
import type { DeviceStore } from '../../../agent-link/src/secure/device-store.ts';
import { DeviceSession, type SessionEnd } from '../../../agent-link/src/session/index.ts';
import { MemoryNetwork } from '../../../agent-link/test-kit/memory.ts';
import { AgentApi, createRemoteHost, type AdapterRuntime, type RemoteHost, type RemoteHostOptions } from '../../src/index.ts';
import { fixture } from './fixture.ts';

export const origin = 'https://or3.example';
export const until = async (ready: () => unknown, ms = 3000) => {
    for (const end = Date.now() + ms; !ready();) {
        if (Date.now() > end) throw Error('Waited too long for ' + ready);
        await new Promise((resolve) => setTimeout(resolve, 5));
    }
};

export function memoryStore() {
    const kept = new Map<string, unknown>();
    return {
        kept,
        get: async (name: string) => structuredClone(kept.get(name)),
        put: async (name: string, value: unknown) => void kept.set(name, structuredClone(value)),
        delete: async (name: string) => void kept.delete(name),
        changeLink: async (change) => {
            const stored = kept.get('link') as { link: SavedLink } | undefined;
            if (stored) kept.set('link', { ...stored, link: change(stored.link) });
        },
    } as DeviceStore & { kept: Map<string, unknown> };
}

/** A passkey made of nothing but its published format. */
export class TestPasskey {
    #key?: { id: string; privateKey: KeyObject };
    counter = 0;
    verified = true;
    origin = origin;
    #data(rpId: string, extra = Buffer.alloc(0)) {
        const count = Buffer.alloc(4);
        count.writeUInt32BE(this.counter);
        const flags = 1 | (this.verified ? 4 : 0) | (extra.length ? 64 : 0);
        return Buffer.concat([createHash('sha256').update(rpId).digest(), Buffer.from([flags]), count, extra]);
    }
    #client(type: string, challenge: string) {
        return Buffer.from(JSON.stringify({ type, challenge, origin: this.origin, crossOrigin: false }));
    }
    create(options: PasskeyJson): PasskeyJson {
        const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
        const id = randomBytes(16);
        this.#key = { id: id.toString('base64url'), privateKey };
        const { x, y } = publicKey.export({ format: 'jwk' });
        const bytes = (value: Buffer) => Buffer.concat([Buffer.from([0x58, value.length]), value]);
        const cose = Buffer.concat([Buffer.from([0xa5, 1, 2, 3, 0x26, 0x20, 1, 0x21]), bytes(Buffer.from(x!, 'base64url')),
            Buffer.from([0x22]), bytes(Buffer.from(y!, 'base64url'))]);
        const auth = this.#data((options.rp as { id: string }).id, Buffer.concat([Buffer.alloc(16), Buffer.from([0, 16]), id, cose]));
        const text = (value: string) => Buffer.concat([Buffer.from([0x60 + value.length]), Buffer.from(value)]);
        const attestation = Buffer.concat([Buffer.from([0xa3]), text('fmt'), text('none'), text('attStmt'), Buffer.from([0xa0]), text('authData'), bytes(auth)]);
        return {
            id: this.#key.id, rawId: this.#key.id, type: 'public-key', clientExtensionResults: {},
            response: {
                clientDataJSON: this.#client('webauthn.create', String(options.challenge)).toString('base64url'),
                attestationObject: attestation.toString('base64url'), transports: ['internal'],
            },
        };
    }
    get(options: PasskeyJson): PasskeyJson {
        const auth = this.#data(String(options.rpId));
        const client = this.#client('webauthn.get', String(options.challenge));
        const signed = Buffer.concat([auth, createHash('sha256').update(client).digest()]);
        return {
            id: this.#key!.id, rawId: this.#key!.id, type: 'public-key', clientExtensionResults: {},
            response: {
                clientDataJSON: client.toString('base64url'), authenticatorData: auth.toString('base64url'),
                signature: sign('sha256', signed, this.#key!.privateKey).toString('base64url'),
            },
        };
    }
}

/** One browser tab. */
export async function connect(access: LinkedAccess, link?: SavedLink) {
    const seen = { locks: [] as LockState[], events: [] as ApiEvent[], routes: [] as unknown[], slept: 0, woke: 0, end: undefined as SessionEnd | undefined };
    link ??= (await access.saved())!;
    const pipe = await access.open(link, AbortSignal.timeout(3000));
    const session = new DeviceSession(pipe, {
        lock: (lock) => void seen.locks.push(lock), event: (item) => void seen.events.push(item), sleeping: () => void seen.slept++, awake: () => void seen.woke++,
        route: (route) => void seen.routes.push(route), ended: (end) => (seen.end = end),
    });
    const welcome = await session.welcome;
    const prove = (method: RequestMethod, path: string, body?: unknown) =>
        access.prove({ link, method, path, body, deviceGeneration: welcome.deviceGeneration });
    const ask = async (method: RequestMethod, path: string, body?: unknown, extra: { proof?: SendProof; approval?: string } = {}) => {
        const { status, body: answer } = await session.request({ method, path, body, ...extra });
        // eslint-disable-next-line @typescript-eslint/no-explicit-any -- each test knows which answer it asked for
        return { status, ...(answer as object) } as Record<string, any>;
    };
    /** Signed, as every send is. */
    const send = async (method: RequestMethod, path: string, body?: unknown, approval?: string) =>
        ask(method, path, body, { proof: await prove(method, path, body), approval });
    const pin = async (value: string, purpose: 'setup' | 'unlock' = 'unlock') => {
        const { challengeId } = await session.ask({ purpose });
        return session.answer(challengeId, { kind: 'pin', pin: value });
    };
    const passkey = async (key: TestPasskey, purpose: 'setup' | 'unlock' = 'unlock') => {
        const { challengeId, options } = await session.ask({ purpose });
        return session.answer(challengeId, { kind: 'passkey', response: purpose === 'setup' ? key.create(options!) : key.get(options!) });
    };
    const approve = async (key: TestPasskey, method: RequestMethod, path: string, body: unknown) => {
        const { challengeId, options } = await session.ask({ purpose: 'approve', request: await hashRequest(method, path, body) });
        return session.answer(challengeId, { kind: 'passkey', response: key.get(options!) });
    };
    return { session, pipe, welcome, seen, ask, send, prove, pin, passkey, approve, link };
}

export async function linkedSetup(t: TestContext, options: RemoteHostOptions & { macApp?: boolean } = {}) {
    const f = fixture(t);
    // Dialogs run on the real clock.
    f.advance(Date.now() - f.store.now());
    const network = new MemoryNetwork();
    const clock = { ticks: 0, passed: 0 };
    const sent: string[] = [];
    const decided: string[] = [];
    const runtime = {
        detectCatalog: () => [], pauseBinding() {}, resumeBinding() {}, reconnectBinding() {}, disconnectBinding() {}, cancelApproval() {},
        sendTurn: (ctx: { turn: { userText: string } }) => {
            sent.push(ctx.turn.userText);
            return { dispatched: true, accepted: true, completed: true };
        },
        resolve: (_ctx: unknown, decision: { selectedOptionId: string }) => {
            decided.push(decision.selectedOptionId);
            return true;
        },
        cancel: () => true,
    } as unknown as AdapterRuntime;
    const prompts: HostPrompt[] = [];
    const app = { allow: true as boolean | ((prompt: HostPrompt) => boolean | Promise<boolean>) };
    let api!: AgentApi;
    let remote!: RemoteHost;
    let moved!: (route: LinkOffer['route']) => void;
    const start = async () => {
        remote = createRemoteHost({
            provider: ({ onRouteChange }) => {
                moved = onRouteChange;
                return network.host('office');
            },
            ticks: () => clock.ticks, handshakeMs: 300, ...options,
        });
        api = new AgentApi({ store: f.store, runtime, link: remote.link });
        await api.start();
        if (options.macApp !== false) {
            const shell = api.connect({ kind: 'owner', from: 'shell' });
            shell.subscribe({
                send: (item) => {
                    if (item.type !== 'changed' || item.what !== 'prompts') return;
                    for (const prompt of api.prompts.list()) {
                        if (prompts.some(({ id }) => id === prompt.id)) continue;
                        prompts.push(prompt);
                        void Promise.resolve(typeof app.allow === 'function' ? app.allow(prompt) : app.allow)
                            .then((allow) => api.prompts.answer(prompt.id, allow));
                    }
                },
                end() {},
            });
        }
        await remote.start();
    };
    const stop = async () => {
        api.beginClose();
        await remote.stop();
        await api.close();
    };
    await start();
    t.after(stop);
    const owner = async (method: string, path: string, body?: unknown) => {
        const { status, body: answer } = await api.connect({ kind: 'owner', from: 'window' }).request({ method, path, body });
        // eslint-disable-next-line @typescript-eslint/no-explicit-any -- each test knows which answer it asked for
        return { status, ...(answer as object) } as Record<string, any>;
    };
    const offer = async () => (await owner('POST', '/api/link')).link.offer as LinkOffer;
    const newDevice = () => {
        const store = memoryStore();
        return { store, access: createLinkedAccess({ provider: network.device, store, origin, now: () => Date.now() + clock.passed }) };
    };
    const linkNew = async (name = 'Safari on iPad') => {
        const device = newDevice();
        const attempt = device.access.link(await offer(), name);
        const outcome = await attempt.outcome;
        if (!outcome.allowed) throw Error('Not linked: ' + outcome.reason);
        return { ...device, code: await attempt.code, link: outcome.link };
    };
    const generations = () => ({
        hostGeneration: f.store.getHostState().hostGeneration, bindingGeneration: f.store.getBinding('local-owner', 'binding').bindingGeneration,
    });
    const message = (text: string) => ({ text, idempotencyKey: 'm' + randomBytes(6).toString('hex'), ...generations() });
    /** Time passes, awake. */
    const pass = (ms: number) => {
        f.advance(ms);
        clock.ticks += ms;
        clock.passed += ms;
    };
    return {
        ...f, network, clock, sent, decided, prompts, app, owner, offer, newDevice, linkNew, message, generations, pass,
        messages: `/api/threads/${f.thread.id}/messages`,
        get api() { return api; }, get remote() { return remote; }, moved: (route: LinkOffer['route']) => moved(route),
        restart: async () => {
            await stop();
            await start();
        },
    };
}
export type Pipe = MessagePipe;
