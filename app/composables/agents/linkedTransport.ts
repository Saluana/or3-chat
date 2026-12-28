/**
 * This browser, talking to agents on the computer it is linked to. One connection carries everything,
 * opened when something is asked. Finding the computer and proving who both ends are belongs to
 * `LinkedAccess`. Nothing here decides what is allowed: the computer does.
 */
import { shallowReactive } from 'vue';
import {
    hashRequest,
    linkErrorText,
    matchAction,
    type ChallengeAnswer,
    type ChallengePurpose,
    type ChallengeRefusal,
    type LinkAttempt,
    type LinkedAccess,
    type LinkErrorCode,
    type LinkOffer,
    type LockState,
    type PasskeyJson,
    type SavedLink,
} from '../../../packages/agent-link/src/contract';
import type { ThisMac } from '../../../packages/agent-link/src/providers/this-mac/device';
import { DeviceSession, NoAnswer, type SessionEnd, type Welcome } from '../../../packages/agent-link/src/session';
import { AgentRequestError, deliverApiEvent, readAnswer, type AgentEventHandlers, type AgentTransport } from './agentTransport';

/** What linking needs from the rest of the app. */
export interface LinkedSupport {
    access: LinkedAccess;
    /** The computers this account can link to right now. */
    offers(): Promise<LinkOffer[]>;
    /** Opens the browser's own passkey window with the options the computer sent. Rejects when it is closed. */
    passkey(purpose: ChallengePurpose['purpose'], options: PasskeyJson): Promise<PasskeyJson>;
    /** Other computers are found through the site's relay, so without one there is nothing to show. */
    needsRelay?: boolean;
    /** The page is inside the Mac app, on the computer itself. macOS asks for everything there. */
    thisMac?: Pick<ThisMac, 'showAgents' | 'showBird' | 'showRename'>;
}

export interface LinkedState {
    /** Undefined until it has been read. Null means this browser isn't linked. */
    saved: SavedLink | null | undefined;
    connection: 'closed' | 'connecting' | 'open';
    hostName: string;
    lock: LockState | null;
    /** Whether this device may approve at all. */
    approvals: boolean;
    /** Reading needs unlocking too. Kept while there is no connection, so an open chat still closes in time. */
    lockReading: boolean;
    /** The computer said so before the connection ended. */
    asleep: boolean;
    /** Why the last connection ended. */
    end: SessionEnd | null;
}
export type UnlockResult = { ok: true } | { ok: false; reason: ChallengeRefusal | 'host_unreachable' };

let support: LinkedSupport | undefined;
/** Call once, before the agent session is first used. Until then this browser can't be a linked device. */
export function setLinkedSupport(value: LinkedSupport | undefined) {
    support = value;
    connection = undefined;
}
export const hasLinkedSupport = () => support !== undefined;
export const linkedNeedsRelay = () => support?.needsRelay === true;

const refused = (status: number, code: LinkErrorCode, hostName?: string) =>
    new AgentRequestError(status, code, linkErrorText(code, hostName || undefined));

export function createLinkedTransport({ access, offers, passkey, thisMac }: LinkedSupport) {
    const state = shallowReactive<LinkedState>({
        saved: undefined, connection: 'closed', hostName: '', lock: null, approvals: false, lockReading: false, asleep: false, end: null,
    });
    let session: { link: SavedLink; live: DeviceSession; welcome: Welcome } | undefined;
    let opening: Promise<NonNullable<typeof session>> | undefined;
    let stop = new AbortController();
    let listener: AgentEventHandlers | undefined;

    async function saved() {
        // An IndexedDB read may finish after this session closed or the device was removed.
        const { signal } = stop;
        const link = await access.saved().catch(() => undefined);
        if (signal.aborted) return undefined;
        state.saved = link ?? null;
        if (!session) state.hostName = link?.hostName ?? '';
        return link;
    }

    async function open(signal: AbortSignal) {
        const ended = () => signal.aborted;
        const link = await saved();
        if (!link || ended()) throw new AgentRequestError(401, 'session_required');
        state.connection = 'connecting';
        let live: DeviceSession | undefined;
        let onEnd = (end: SessionEnd) => { state.end = end; };
        const onAbort = () => live?.close();
        try {
            const pipe = await access.open(link, signal);
            if (ended()) {
                pipe.close();
                throw new AgentRequestError(401, 'session_required');
            }
            live = new DeviceSession(pipe, {
                event: item => { if (session?.live === live && listener) deliverApiEvent(item, listener); },
                lock: lock => { state.lock = lock; },
                sleeping: () => { state.asleep = true; },
                awake: () => { state.asleep = false; },
                route: route => void access.saveRoute(route).catch(() => { /* The old one may still work. */ }),
                ended: end => onEnd(end),
            });
            signal.addEventListener('abort', onAbort, { once: true });
            const welcome = await live.welcome;
            signal.throwIfAborted();
            session = { link, live, welcome };
            Object.assign(state, {
                connection: 'open', hostName: welcome.hostName, lock: welcome.lock, approvals: welcome.approvals,
                lockReading: welcome.lockReading === true, asleep: false, end: null,
            } satisfies Partial<LinkedState>);
            onEnd = (end) => {
                signal.removeEventListener('abort', onAbort);
                if (session?.live !== live) return;
                session = undefined;
                Object.assign(state, { connection: 'closed', lock: null, end } satisfies Partial<LinkedState>);
                if (end === 'removed') void forget();
                const lost = listener;
                listener = undefined;
                lost?.lost();
            };
            if (!live.end) return session;
            // It ended in between.
            onEnd(live.end);
            throw refused(409, 'host_unreachable', link.hostName);
        } catch (error) {
            signal.removeEventListener('abort', onAbort);
            live?.close();
            if (ended()) throw new AgentRequestError(401, 'session_required');
            state.connection = 'closed';
            if (error instanceof AgentRequestError) throw error;
            if (error instanceof NoAnswer && error.end === 'removed') {
                await forget();
                throw new AgentRequestError(401, 'session_required');
            }
            // Nothing was sent, so this is a plain no. A 5xx or no status would mean nobody knows.
            throw refused(409, state.asleep ? 'host_asleep' : 'host_unreachable', link.hostName);
        }
    }
    function ready() {
        if (session) return Promise.resolve(session);
        if (opening) return opening;
        const mine = opening = open(stop.signal).finally(() => { if (opening === mine) opening = undefined; });
        return mine;
    }

    function stopOpening() {
        stop.abort();
        stop = new AbortController();
        opening = undefined;
    }
    async function forget() {
        stopOpening();
        Object.assign(state, { saved: null, hostName: '', approvals: false, lockReading: false } satisfies Partial<LinkedState>);
        await access.forget().catch(() => {});
    }
    function close() {
        stopOpening();
        listener = undefined;
        const live = session?.live;
        session = undefined;
        live?.close();
        Object.assign(state, { connection: 'closed', lock: null, end: null, asleep: false } satisfies Partial<LinkedState>);
    }

    /** Sets up, unlocks, or agrees to one request. A PIN is asked for by the screen, a passkey by the browser, and macOS asks by itself. */
    async function confirm(purpose: ChallengePurpose, pin?: string, replacePin = false): Promise<{ ok: true; approval?: string } | Extract<UnlockResult, { ok: false }>> {
        try {
            const { live } = await ready();
            const challenge = await live.ask(purpose);
            let answer: ChallengeAnswer;
            if (pin !== undefined) answer = { kind: 'pin', pin, ...(replacePin && { replacePin: true as const }) };
            else if (state.lock && 'method' in state.lock && state.lock.method === 'mac') answer = { kind: 'mac' };
            else if (!challenge.options) return { ok: false, reason: 'passkey_failed' };
            else {
                try {
                    answer = { kind: 'passkey', response: await passkey(purpose.purpose, challenge.options) };
                } catch {
                    return { ok: false, reason: 'passkey_failed' };
                }
            }
            const result = await live.answer(challenge.challengeId, answer);
            return result.ok ? { ok: true, ...(result.approval && { approval: result.approval }) } : { ok: false, reason: result.reason };
        } catch (error) {
            // The computer said no to the question itself, by name.
            const code = error instanceof Error && 'code' in error && !(error instanceof AgentRequestError) ? error.code : undefined;
            return { ok: false, reason: typeof code === 'string' ? code as ChallengeRefusal : 'host_unreachable' };
        }
    }

    const transport: AgentTransport = {
        clear(forgetLink) {
            close();
            if (forgetLink) void forget();
        },
        async exchange() {
            throw new AgentRequestError(401);
        },
        async request<T>(...[method, path, body, signal]: Parameters<AgentTransport['request']>) {
            const { live, link, welcome } = await ready();
            const action = matchAction(method, path, body);
            if (!action) throw refused(404, 'unknown_action', welcome.hostName);
            if (action.class === 'host') throw refused(403, 'host_only', welcome.hostName);
            const signs = action.class === 'send' || action.class === 'approve';
            const ask = async (approval?: string) => {
                const proof = signs
                    ? await access.prove({ link, method, path, body, deviceGeneration: welcome.deviceGeneration }) : undefined;
                return live.request({ method, path, body, proof, approval }, signal).catch((error: unknown) => {
                    if (error instanceof NoAnswer) throw new AgentRequestError(null);
                    throw error;
                });
            };
            let answer = await ask();
            // Only the computer knows whether this is a question or an approval. Its no means nothing happened yet.
            if (action.class === 'approve' && answer.status === 403 &&
                (answer.body as { code?: string } | null)?.code === 'passkey_required') {
                const agreed = await confirm({ purpose: 'approve', request: await hashRequest(method, path, body) });
                if (!agreed.ok) throw refused(403, agreed.reason, welcome.hostName);
                answer = await ask(agreed.approval);
            }
            return readAnswer<T>(answer);
        },
        subscribe(handlers, lastEventId) {
            let closed = false;
            void ready().then(({ live }) => {
                if (closed) return;
                listener = handlers;
                live.subscribe(lastEventId);
                handlers.restored();
            }).catch((error: unknown) => { if (!closed) handlers.lost(error); });
            return () => {
                closed = true;
                if (listener === handlers) listener = undefined;
            };
        },
    };

    return {
        transport,
        /** Read only. Screens for linking, the lock and the connection follow it. */
        state,
        saved,
        offers,
        thisMac,
        /** Shows a code on both screens. When it is allowed, this browser is linked. */
        link(offer: LinkOffer, deviceName: string): LinkAttempt {
            const attempt = access.link(offer, deviceName);
            void attempt.outcome.then((outcome) => {
                if (!outcome.allowed) return;
                close();
                Object.assign(state, { saved: outcome.link, hostName: outcome.link.hostName } satisfies Partial<LinkedState>);
            });
            return attempt;
        },
        /** With a passkey, or with the PIN when one is given. */
        async setUp(pin?: string): Promise<UnlockResult> {
            return confirm({ purpose: 'setup' }, pin);
        },
        /** Requires the current PIN and permission at the host before asking the browser for a passkey. */
        async requestPasskey(pin: string): Promise<UnlockResult> {
            return confirm({ purpose: 'unlock' }, pin, true);
        },
        async unlock(pin?: string): Promise<UnlockResult> {
            return confirm({ purpose: 'unlock' }, pin);
        },
        /** This browser forgets the computer. The computer still lists it until it is removed there. */
        async forget() {
            close();
            await forget();
        },
    };
}
export type LinkedConnection = ReturnType<typeof createLinkedTransport>;

let connection: LinkedConnection | undefined;
/** The page's one connection, which the agent session uses too. Undefined where linking isn't possible. */
export function useLinkedConnection(): LinkedConnection | undefined {
    if (!connection && support) connection = createLinkedTransport(support);
    return connection;
}
