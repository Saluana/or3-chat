import { onMounted, onUnmounted, ref, shallowRef } from 'vue';
import type { RemoteBootstrap, RemoteDevice } from '~~/shared/remote-access/hosted';
import { LinkError, RECONNECT_MS, SILENCE_MS, type ChallengeAnswer, type MessagePipe } from '~~/packages/agent-link/src/contract';
import { askPasskey, canUsePasskey } from '~~/packages/agent-link/src/secure/passkey';
import { nudgeWorkspaceSyncPull } from '~/core/sync/pull-nudge';
import type { SessionPayload } from '~/composables/auth/useSessionContext';
import { remoteRequest, setRemoteTransport } from '~/utils/remote-access';
import { authorizeOwner, directory, DirectoryError, finishOwner, type takeFragment } from './directory';
import { clearGuest, openGuest } from './guest';
import { forgetOwner, openOwner, type Unlock } from './owner';

type Page = 'connecting' | 'unavailable' | 'private' | 'pair' | 'unlock' | 'member' | 'workspace';
type Session = SessionPayload & { registrationMode?: 'open' | 'disabled' | 'invite_only' };
const checkMs = 15_000;

export function useRemoteGate(fragment: ReturnType<typeof takeFragment>, ready: (session: SessionPayload) => void, cleanup: () => Promise<void>) {
    const page = ref<Page>('connecting');
    const problem = ref('');
    const busy = ref(false);
    const code = ref('');
    const challenge = shallowRef<Unlock>();
    const pin = ref('');
    const usePin = ref(false);
    const email = ref('');
    const password = ref('');
    const signup = ref(false);
    const invited = ref(false);
    const allowRegistration = ref(false);
    let answer: ((value: ChallengeAnswer) => void) | undefined;
    let controller: AbortController | undefined;
    let cloudOrigin = '';
    let liveAccount = '';
    let role: 'owner' | 'member' | undefined;
    let started = false;
    let connected = false;
    let checking = false;
    let attempts = 0;
    const elsewhere = ref(false);
    let shouldRetry = false;
    let timer: ReturnType<typeof setTimeout>;
    let ending = false;

    function stop() {
        clearTimeout(timer);
        controller?.abort();
        controller = undefined;
        setRemoteTransport(null);
        answer = undefined;
        connected = checking = busy.value = false;
        password.value = pin.value = code.value = '';
        challenge.value = undefined;
    }

    function retry() {
        shouldRetry = true;
        clearTimeout(timer);
        if (document.hidden || ending) return;
        const delay = RECONNECT_MS[Math.min(++attempts, RECONNECT_MS.length - 1)];
        timer = setTimeout(connect, delay);
    }

    function failed(error: unknown, signal: AbortSignal) {
        if (signal.aborted) return;
        stop();
        page.value = 'unavailable';
        if (error instanceof LinkError) {
            if (error.code === 'too_many_connections') {
                elsewhere.value = true;
                problem.value = 'This Mac is already open in another tab. Close that tab to continue here.';
                return;
            }
            if (error.code === 'offer_unavailable') {
                problem.value = 'On your Mac, open Remote access and choose Pair a device.';
                return retry();
            }
            if (['removed', 'link_refused', 'blocked', 'code_mismatch', 'remote_off', 'offer_expired'].includes(error.code)) {
                problem.value = error.message;
                return;
            }
        }
        if (error instanceof DirectoryError && [400, 403].includes(error.status)) {
            page.value = 'private';
            problem.value = 'Sign in with the account connected to this Mac.';
            return;
        }
        problem.value = navigator.onLine === false
            ? 'You’re offline. We’ll reconnect when your network returns.'
            : 'Can’t reach the Mac. Check that it’s awake and running OR3. We’ll keep trying.';
        retry();
    }

    function accept(session: Session, signal: AbortSignal) {
        signal.throwIfAborted();
        const identity = session.session;
        if (!identity?.authenticated || !identity.user?.id || !identity.workspace?.id || !session.appAccessAllowed)
            throw new Error('Missing workspace');
        const id = JSON.stringify([role, identity.user.id, identity.workspace.id]);
        if (liveAccount && liveAccount !== id) return void end();
        const recovering = page.value !== 'workspace';
        liveAccount = id;
        page.value = document.hidden ? 'connecting' : 'workspace';
        busy.value = false;
        attempts = 0;
        problem.value = email.value = password.value = '';
        if (!document.hidden) {
            if (!started) {
                started = true;
                ready(session);
            } else if (recovering) nudgeWorkspaceSyncPull(identity.workspace.id);
        }
        clearTimeout(timer);
        timer = setTimeout(check, SILENCE_MS - checkMs);
    }

    async function sessionRead(signal: AbortSignal): Promise<Session> {
        const limit = AbortSignal.any([signal, AbortSignal.timeout(checkMs)]);
        const response = await remoteRequest('session.read', {}, limit);
        if (!response.ok) throw new Error('Mac unavailable');
        return response.json();
    }

    async function check() {
        const signal = controller?.signal;
        if (!signal || !connected || checking || !liveAccount || document.hidden || ending) return;
        checking = true;
        try {
            const session = await sessionRead(signal);
            if (!session.session?.authenticated && !signal.aborted) return void end();
            accept(session, signal);
        } catch (error) { failed(error, signal); }
        finally { if (!signal.aborted) checking = false; }
    }

    async function prompt(request: Unlock, signal: AbortSignal) {
        const passkey = !!request.options && (await canUsePasskey().catch(() => false));
        signal.throwIfAborted();
        usePin.value = request.lock.state === 'locked' ? request.lock.method === 'pin' : !passkey;
        problem.value = request.error ?? '';
        challenge.value = request;
        page.value = 'unlock';
        busy.value = false;
        return new Promise<ChallengeAnswer>((resolve) => { answer = resolve; });
    }

    async function unlock() {
        const request = challenge.value;
        const respond = answer;
        if (!respond || !request || busy.value) return;
        busy.value = true;
        try {
            if (usePin.value) respond({ kind: 'pin', pin: pin.value });
            else {
                if (!request.options) throw Error();
                const response = await askPasskey(request.lock.state === 'setup' ? 'setup' : 'unlock', request.options);
                respond({ kind: 'passkey', response });
            }
            if (respond === answer) {
                answer = undefined;
                page.value = 'connecting';
                pin.value = '';
            }
        } catch {
            if (respond !== answer) return;
            busy.value = false;
            problem.value = 'Passkey cancelled. Try again when you’re ready.';
        }
    }

    async function member(session: Session, signal: AbortSignal) {
        if (liveAccount) return void end();
        allowRegistration.value = session.registrationMode === 'open';
        invited.value = signup.value = false;
        if (fragment.invite) {
            const response = await remoteRequest('auth.invite', { code: fragment.invite }, signal);
            if (response.ok) {
                const invitation = await response.json() as { email?: unknown; returning?: boolean };
                signal.throwIfAborted();
                if (typeof invitation.email !== 'string') throw new Error('Missing invitation');
                email.value = invitation.email;
                invited.value = true;
                signup.value = invitation.returning !== true;
            } else {
                fragment.invite = null;
                problem.value = 'This invitation is no longer valid. Ask the host for a new link.';
            }
        }
        signal.throwIfAborted();
        page.value = 'member';
    }

    async function submit() {
        const signal = controller?.signal;
        if (!signal || busy.value) return;
        busy.value = true;
        problem.value = '';
        try {
            const result = await remoteRequest(signup.value ? 'auth.signup' : 'auth.signin', {
                email: email.value.trim(), password: password.value,
                ...(invited.value && { code: fragment.invite }),
            }, AbortSignal.any([signal, AbortSignal.timeout(30_000)]));
            const payload = await result.json() as Session & { statusMessage?: string };
            signal.throwIfAborted();
            if (!result.ok) {
                problem.value = payload.statusMessage || 'Check your email and password and try again.';
                return;
            }
            fragment.invite = null;
            accept(payload, signal);
        } catch (error) { failed(error, signal); }
        finally { if (!signal.aborted) busy.value = false; }
    }

    async function owner() {
        if (busy.value || !cloudOrigin) return;
        stop();
        const { signal } = controller = new AbortController();
        busy.value = true;
        try { await authorizeOwner(cloudOrigin, signal); }
        catch (error) { failed(error, signal); }
    }

    async function connect() {
        if (ending) return;
        stop();
        elsewhere.value = shouldRetry = false;
        if (!attempts) {
            page.value = 'connecting';
            problem.value = '';
        }
        const { signal } = controller = new AbortController();
        try {
            const info = await directory<RemoteBootstrap>('bootstrap', undefined, signal);
            signal.throwIfAborted();
            cloudOrigin = info.cloudOrigin;
            if (fragment.device) {
                const id = fragment.device;
                fragment.device = null;
                await finishOwner(id, signal);
            }
            let device: RemoteDevice | undefined;
            if (role !== 'member' && !fragment.invite) {
                try { device = await directory<RemoteDevice>('device', undefined, signal); }
                catch (error) {
                    if (!(error instanceof DirectoryError && error.status === 403)) throw error;
                }
            }
            signal.throwIfAborted();
            // Private and unreachable both withhold the shared host key. Never discard a draft on this alone.
            if (!device && info.mode !== 'shared' && (role === 'member' || fragment.invite))
                throw new Error('Sharing unavailable');
            if (!device && (info.mode !== 'shared' || role === 'owner')) {
                if (liveAccount) return void end();
                page.value = 'private';
                return;
            }
            let pipe: MessagePipe;
            if (device) {
                role = 'owner';
                pipe = await openOwner(device, {
                    code(value) {
                        if (signal.aborted) return;
                        code.value = value;
                        page.value = 'pair';
                    },
                    unlock: request => prompt(request, signal),
                }, signal);
            } else {
                role = 'member';
                pipe = await openGuest(info, signal);
            }
            if (signal.aborted) return pipe.close();
            setRemoteTransport(pipe);
            void pipe.closed.then(() => failed(undefined, signal));
            const session = await sessionRead(signal);
            signal.throwIfAborted();
            connected = true;
            if (session.session?.authenticated || role === 'owner') accept(session, signal);
            else await member(session, signal);
        } catch (error) { failed(error, signal); }
    }

    async function end() {
        if (ending) return;
        ending = true;
        page.value = 'connecting';
        stop();
        clearGuest();
        await Promise.allSettled([
            ...(role === 'owner' ? [directory('device/logout', {}), forgetOwner()] : []),
            ...(started ? [cleanup()] : []),
        ]);
        location.replace('/');
    }
    function resume() {
        if (document.hidden) {
            if (page.value === 'workspace') page.value = 'connecting';
            clearTimeout(timer);
        } else if (liveAccount && controller) void check();
        else if (!controller && shouldRetry) void connect();
    }
    onMounted(() => {
        window.addEventListener('online', resume);
        document.addEventListener('visibilitychange', resume);
        window.addEventListener('or3:remote-session-ended', end);
        void connect();
    });
    onUnmounted(() => {
        stop();
        clearGuest();
        window.removeEventListener('online', resume);
        document.removeEventListener('visibilitychange', resume);
        window.removeEventListener('or3:remote-session-ended', end);
    });

    return {
        page, elsewhere, problem, busy, code, challenge, usePin, pin, signup, invited, allowRegistration, email, password,
        connect, owner, unlock, submit, end,
    };
}
