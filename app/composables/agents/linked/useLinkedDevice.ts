/**
 * This browser as a linked device, as the screens see it: what is locked, what is wrong with the
 * connection, and linking. One per page. The computer decides everything; this only follows.
 */
import { computed, effectScope, onScopeDispose, reactive, ref, shallowRef, watch } from 'vue';
import { linkErrorText, type LinkAttempt, type LinkOffer, type LinkRefusal, type LockState } from '../../../../packages/agent-link/src/contract';
import { nameThisDevice } from '../../../../packages/agent-link/src/secure/passkey';
import { agentClientKind } from '../agentTransport';
import { useLinkedConnection, type LinkedConnection, type UnlockResult } from '../linkedTransport';
import { lastRelayUrl } from '../useAgentAccess';
import { useAgentSession, type AgentSession } from '../useAgentSession';

export type Linking =
    | { step: 'ready' }
    | { step: 'connecting' }
    | { step: 'code'; code: string }
    | { step: 'failed'; reason: LinkRefusal | 'code_mismatch'; message: string };

/** When this tab last heard from the computer. A time, and nothing about it. */
const CONTACT_KEY = 'or3:agents:linked-contact';
function savedContact() {
    try {
        return Number(localStorage.getItem(CONTACT_KEY)) || undefined;
    } catch {
        return undefined;
    }
}

const time = new Intl.DateTimeFormat(undefined, { hour: 'numeric', minute: '2-digit' });
const day = new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric' });
const when = (at: number) => (new Date(at).toDateString() === new Date().toDateString() ? time : day).format(at);

export function createLinkedDevice(connection: LinkedConnection, session: AgentSession) {
    const state = connection.state;
    const saved = computed(() => state.saved);
    /** This page is inside the Mac app, on the computer running the agents. */
    const { thisMac } = connection;
    const hostName = computed(() => thisMac ? 'this Mac'
        : (state.hostName || state.saved?.hostName || 'your computer').replace(/\.local$/, ''));

    // The computer doesn't say when the unlocked time runs out, so it is counted down here too.
    const expired = ref(false);
    let until = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;
    function runOut() {
        expired.value = true;
        // Without a connection nobody else can say so, and a chat may still be open on the screen.
        const { status, readingLocked } = session.state;
        if (!state.lock && state.saved && state.lockReading && !readingLocked && status !== 'idle' && status !== 'disabled')
            session.hideUntilUnlocked(status);
    }
    watch(() => state.lock, next => {
        // The connection went. What was unlocked still runs out in time.
        if (!next) {
            if (Date.now() >= until) runOut();
            return;
        }
        clearTimeout(timer);
        expired.value = false;
        until = 0;
        if (next.state !== 'unlocked') return;
        until = Date.now() + next.remainingMs;
        timer = setTimeout(runOut, next.remainingMs);
    }, { immediate: true, flush: 'sync' });
    onScopeDispose(() => clearTimeout(timer));
    /** Null while there is no connection, so nobody knows. */
    const lock = computed<LockState | null>(() => state.lock?.state === 'unlocked' && expired.value
        ? { state: 'locked', method: state.lock.method } : state.lock);
    // The host and this device may be in different time zones or have different clocks.
    const lockTime = computed(() => {
        if (lock.value?.state !== 'unlocked') return '';
        const sameDay = new Date(until).toDateString() === new Date().toDateString();
        return time.format(until) + (sameDay ? '' : ` on ${day.format(until)}`);
    });
    const locked = computed(() => !!lock.value && lock.value.state !== 'unlocked');
    onScopeDispose(session.onLockedOut(() => { if (state.lock?.state === 'unlocked') expired.value = true; }));
    /** An unlock or a set up is under way. */
    const busy = ref(false);
    // A device may lock reading too. Only reading again tells.
    watch(() => lock.value?.state, (next, previous) => {
        if (previous === 'unlocked' && next && next !== 'unlocked' && session.state.status === 'ready') void session.refresh();
        // Another tab unlocked it.
        if (next === 'unlocked' && !busy.value && session.state.readingLocked) void session.connect();
    });

    /** `done` runs while the unlock panel is still there, so focus can move straight from it to the message. */
    async function prove(run: () => Promise<UnlockResult>, done?: () => void): Promise<UnlockResult> {
        if (busy.value) return { ok: false, reason: 'challenge_expired' };
        busy.value = true;
        try {
            const result = await run();
            if (result.ok && session.state.readingLocked) await session.connect();
            if (result.ok) done?.();
            return result;
        } finally {
            busy.value = false;
        }
    }

    // Linking.
    const linking = shallowRef<Linking>({ step: 'ready' });
    const offer = shallowRef<LinkOffer | null>(null);
    const removed = ref(false);
    let attempt: LinkAttempt | undefined;
    const offerStatus = ref<'checking' | 'ready' | 'unavailable'>('checking');
    let lookup: Promise<void> | undefined;
    function lookForOffer(): Promise<void> {
        if (attempt) return Promise.resolve();
        if (lookup) return lookup;
        const current = connection.offers().then(found => {
            if (lookup !== current) return;
            // OR3 leaves out the ones that ended. This device's clock may be wrong.
            offer.value = found.sort((a, b) => b.endsAt - a.endsAt)[0] ?? null;
            // A later empty poll must not bring back a previous attempt’s refusal.
            if (offer.value && linking.value.step === 'failed') linking.value = { step: 'ready' };
            offerStatus.value = 'ready';
        }).catch(() => {
            if (lookup !== current) return;
            offer.value = null;
            offerStatus.value = 'unavailable';
        }).finally(() => {
            if (lookup === current) lookup = undefined;
        });
        return lookup = current;
    }
    onScopeDispose(() => { lookup = undefined; });
    let finishing: Promise<boolean> | undefined;
    /** Resolves to whether this device is now linked. A second call shares the question already asked. */
    function startLinking(): Promise<boolean> {
        if (attempt) return finishing!;
        const chosen = offer.value;
        if (!chosen) return Promise.resolve(false);
        lookup = undefined;
        linking.value = { step: 'connecting' };
        lookup = undefined;
        const mine = attempt = connection.link(chosen, nameThisDevice());
        void mine.code.then(code => { if (attempt === mine) linking.value = { step: 'code', code }; }, () => {});
        return finishing = mine.outcome.then(async outcome => {
            if (attempt !== mine) return false;
            attempt = undefined;
            // Each offer is good for one try.
            offer.value = null;
            if (outcome.allowed) {
                removed.value = false;
                linking.value = { step: 'ready' };
                await session.connect();
                return true;
            }
            linking.value = outcome.reason === 'cancelled' ? { step: 'ready' } : {
                step: 'failed',
                reason: outcome.reason,
                message: !thisMac || outcome.reason === 'remote_off' ? linkErrorText(outcome.reason, hostName.value)
                    : outcome.reason === 'link_refused' ? 'Not allowed. Your agents stay in the OR3 app.' : 'That didn’t work. Try again.',
            };
            return false;
        });
    }
    /** Looks for the computer and asks it in one go, unless it stopped being wanted meanwhile. */
    async function link(wanted: () => boolean = () => true): Promise<boolean> {
        if (!attempt) await lookForOffer();
        return wanted() ? startLinking() : false;
    }
    function cancelLinking() {
        lookup = undefined;
        attempt?.cancel();
        attempt = undefined;
        offer.value = null;
        linking.value = { step: 'ready' };
    }
    watch(() => state.end, end => {
        if (end !== 'removed') return;
        removed.value = true;
        // Nothing read from the computer stays on a device it has removed.
        session.disconnect();
    }, { immediate: true });
    if (state.saved === undefined) void connection.saved();

    // The connection.
    const failures = ref(0);
    const lastContact = ref(savedContact());
    function contact() {
        lastContact.value = Date.now();
        try {
            localStorage.setItem(CONTACT_KEY, String(lastContact.value));
        } catch { /* Kept for this tab only. */ }
    }
    watch(() => state.connection, (next, previous) => {
        if (next === 'open' || previous === 'open') contact();
        if (next === 'open') failures.value = 0;
        else if (next === 'closed' && previous === 'connecting') failures.value++;
    }, { flush: 'sync' });

    /** The relay moved while this page was open. A page may only reach the one it was loaded with. */
    const mustReload = ref(false);
    function blocked({ blockedURI }: SecurityPolicyViolationEvent) {
        const relay = lastRelayUrl();
        try {
            if (!relay || new URL(blockedURI).host !== new URL(relay).host) return;
        } catch {
            return; // `inline` and the like.
        }
        mustReload.value = true;
    }
    // Saved messages survive a reload. Return a volatile message so the person can copy it first.
    watch(() => {
        const held = session.state.held;
        return mustReload.value && held && !held.saved && !held.saving && !held.sending;
    }, cancel => { if (cancel) void session.cancelHeld(); }, { flush: 'sync' });
    const online = ref(typeof navigator === 'undefined' || navigator.onLine !== false);
    const trying = ref(false);
    async function tryAgain() {
        if (mustReload.value) return location.reload();
        trying.value = true;
        await session.connect();
        trying.value = false;
    }

    /** The one thing wrong with reaching the computer, as a sentence, or null. */
    const problem = computed<string | null>(() => {
        const { status } = session.state;
        const lost = status === 'reconnecting'
            || (status === 'connecting' && failures.value > 0)
            || (state.connection === 'closed' && session.state.readingLocked);
        if (!state.saved || !(lost || state.asleep)) return null;
        const name = hostName.value;
        if (mustReload.value) return `This page can’t reach ${name} any more. Copy any unsent message, then reload.`;
        if (!online.value && !thisMac) return 'You’re offline. Check your connection.';
        const { end } = state;
        const said = end === 'remote_off' || end === 'other_server' || end === 'host_paused' || end === 'too_many_connections' || end === 'protocol_error'
            ? end : state.asleep ? 'host_asleep' : failures.value > 1 ? 'host_unreachable' : undefined;
        if (!said) return end === 'stopping' ? `OR3 isn’t open on ${name}.` : `Reconnecting to ${name}…`;
        if (said === 'host_unreachable' && end === 'stopping') return `OR3 isn’t open on ${name}.`;
        const contacted = said === 'host_unreachable' && lastContact.value ? ` Last contact ${when(lastContact.value)}.` : '';
        return linkErrorText(said, name) + contacted;
    });

    /** Why this device can't answer a request, in a sentence. Undefined when it can. */
    function answerElsewhere({ kind }: { kind: 'approval' | 'question' }): string | undefined {
        const current = lock.value;
        if (!current || state.asleep || state.connection !== 'open' || session.state.status !== 'ready') {
            return kind === 'approval'
                ? `Waiting for ${hostName.value} to reconnect.`
                : `You can answer when ${hostName.value} is back.`;
        }
        if (kind === 'question') return current.state === 'unlocked' ? undefined : 'Unlock to answer.';
        const there = `Answer this on ${hostName.value}.`;
        if (current.state === 'blocked') return there;
        if (current.state !== 'setup' && current.method === 'pin') return `Approving needs a passkey. ${there} In agent settings, choose Connection → Use a passkey.`;
        if (!state.approvals) return thisMac ? there : `${there} To approve from here, open Agents → Your devices on the Mac and turn on approvals for this device.`;
        if (current.state === 'setup') return 'Choose how to unlock before you answer.';
        return undefined;
    }

    watch(() => !state.asleep && state.connection === 'open' && session.state.status === 'ready', (online, wasOnline) => {
        if (online && wasOnline === false) session.state.decisionErrors = {};
    });

    // While reading is locked, the session stays at 'unavailable' with no event listener,
    // so if the host drops we still kick off reconnect backoff.
    watch(() => state.connection, (now, before) => {
        if (before === 'open' && now === 'closed' && state.saved && session.state.readingLocked) {
            void session.connect();
        }
    });

    // "Send when it's back" goes as soon as the agent can take it, and only from an unlocked device.
    const canDeliver = () => session.state.status === 'ready' && lock.value?.state === 'unlocked' &&
        !state.asleep && state.connection === 'open' && !mustReload.value;
    watch([canDeliver, () => session.state.threads, () => session.state.bindings], ([ready]) => {
        if (ready && !session.state.held) void session.restoreHeld(canDeliver);
    }, { immediate: true });
    watch(() => {
        const { held, host, modelBusy } = session.state;
        if (!held || held.sending || held.saving || held.error || session.isSending(held.threadId) || !canDeliver()) return '';
        const binding = session.bindingFor(held.threadId);
        return [held.id, binding?.status, binding?.pausedAt, host?.paused, !!modelBusy[held.threadId]].join('|');
    }, key => { if (key) void session.sendHeld(canDeliver); });

    // Look again the moment the page is back in front or the network returns.
    function wake() {
        online.value = navigator.onLine !== false;
        if (document.visibilityState !== 'visible') return;
        if (state.lock?.state !== 'locked' && Date.now() >= until) runOut();
        if (!online.value && !thisMac) return;
        const { status } = session.state;
        if (state.saved && !removed.value && (status === 'reconnecting' || status === 'unavailable')) void session.connect();
    }
    if (typeof window !== 'undefined') {
        document.addEventListener('visibilitychange', wake);
        document.addEventListener('securitypolicyviolation', blocked);
        window.addEventListener('online', wake);
        window.addEventListener('offline', wake);
        window.addEventListener('pageshow', wake);
        onScopeDispose(() => {
            document.removeEventListener('visibilitychange', wake);
            document.removeEventListener('securitypolicyviolation', blocked);
            window.removeEventListener('online', wake);
            window.removeEventListener('offline', wake);
            window.removeEventListener('pageshow', wake);
        });
    }

    return reactive({
        saved, hostName, lock, lockTime, locked, busy,
        /** The message box stays the unlock button until the unlock has finished. */
        covered: computed(() => locked.value || busy.value),
        problem, mustReload, trying, tryAgain, removed, linking, offer, offerStatus,
        /** What the button beside the problem says. */
        retryLabel: computed(() => mustReload.value ? 'Reload' : 'Try again'),
        /** Opens the app's own agent screens. Only inside the Mac app. */
        showAgents: thisMac && (() => thisMac.showAgents()),
        showBird: thisMac?.showBird,
        /** Opens an agent's name for editing there. A linked device can't rename. */
        showRename: thisMac?.showRename,
        /** Forgets the computer on this device only. Not inside the Mac app, which is the computer. */
        unlink: thisMac ? undefined : async () => {
            await connection.forget();
            session.disconnect();
        },
        lookForOffer, link, startLinking, cancelLinking, answerElsewhere,
        unlock: (pin?: string, done?: () => void) => prove(() => connection.unlock(pin), done),
        requestPasskey: (pin: string) => prove(() => connection.requestPasskey(pin)),
        setUp: (pin?: string, done?: () => void) => prove(() => connection.setUp(pin), done),
    });
}
export type LinkedDevice = ReturnType<typeof createLinkedDevice>;

let made: { connection: LinkedConnection; session: AgentSession; view: LinkedDevice; stop: () => void } | undefined;
/** Undefined unless this page is a linked device, or could become one. */
export function useLinkedDevice(): LinkedDevice | undefined {
    if (agentClientKind() !== 'linked') return undefined;
    const connection = useLinkedConnection();
    if (!connection) return undefined;
    const session = useAgentSession();
    if (made?.connection !== connection || made.session !== session) {
        made?.stop();
        // Detached, so it outlives whichever screen asked first.
        const scope = effectScope(true);
        made = { connection, session, view: scope.run(() => createLinkedDevice(connection, session))!, stop: () => scope.stop() };
    }
    return made.view;
}
