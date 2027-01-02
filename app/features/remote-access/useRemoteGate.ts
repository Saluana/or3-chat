import { computed, onMounted, onUnmounted, ref, shallowRef, watch } from 'vue';
import type { RemoteBootstrap, RemoteDevice } from '~~/shared/remote-access/hosted';
import { LinkError, RECONNECT_MS, SILENCE_MS, type ChallengeAnswer, type MessagePipe } from '~~/packages/agent-link/src/contract';
import { askPasskey, canUsePasskey } from '~~/packages/agent-link/src/secure/passkey';
import { nudgeWorkspaceSyncPull } from '~/core/sync/pull-nudge';
import type { SessionPayload } from '~/composables/auth/useSessionContext';
import { readOpenRouterPkceAttempt, isCurrentOpenRouterPkceAttempt } from '~/core/auth/openrouter-pkce';
import { remoteRequest, setRemoteTransport } from '~/utils/remote-access';
import { authorizeOwner, directory, DirectoryError, finishOwner, type takeFragment } from './directory';
import { clearGuest, openGuest } from './guest';
import { forgetOwner, openOwner, type Unlock } from './owner';

type Page = 'connecting' | 'unavailable' | 'private' | 'waitingForPair' | 'pair' | 'unlock' | 'member' | 'workspace';
type Session = SessionPayload & { memberPluginNotice?: boolean; registrationMode?: 'open' | 'disabled' | 'invite_only' };
const checkMs = 15_000;

class WorkspaceDenied extends Error {
    constructor(readonly pairingRequired: boolean) {
        super(pairingRequired
            ? 'This pairing is no longer valid. Choose Forget this device here, then Pair a device in Remote access on your Mac.'
            : 'Check that your original personal workspace is active on the Mac and has no other members.');
    }
}

export function useRemoteGate(fragment: ReturnType<typeof takeFragment>, ready: (session: SessionPayload) => void, cleanup: () => Promise<void>) {
    const page = ref<Page>('connecting');
    const problem = ref('');
    const busy = ref(false);
    const connecting = ref(false);
    const code = ref('');
    const connectedOwner = ref<{ email?: string | null }>();
    const challenge = shallowRef<Unlock>();
    const pin = ref('');
    const usePin = ref(false);
    const canCreatePasskey = ref(false);
    const email = ref('');
    const password = ref('');
    const newPassword = ref('');
    const signup = ref(false);
    const invited = ref(false);
    const inviteRecovery = ref<'offer' | 'signin'>();
    const creating = computed(() => signup.value && inviteRecovery.value !== 'signin');
    const returning = computed(() => invited.value && !signup.value && inviteRecovery.value !== 'signin');
    const pluginNotice = ref(false);
    const allowRegistration = ref(false);
    let formRevision = 0;
    watch([email, password, newPassword], () => { ++formRevision; }, { flush: 'sync' });
    let answer: ((value: ChallengeAnswer) => void) | undefined;
    let controller: AbortController | undefined;
    let cloudOrigin = '';
    let liveAccount = '';
    let role: 'owner' | 'member' | undefined;
    let guestHost: RemoteBootstrap | undefined;
    let started = false;
    let connected = false;
    let confirmTransport: (() => void) | undefined;
    let submitted = false;
    let checking = false;
    let attempts = 0;
    const elsewhere = ref(false);
    const needsPairing = ref(false);
    let shouldRetry = false;
    let timer: ReturnType<typeof setTimeout>;
    let ending = false;

    function stop(keepForm = false) {
        clearTimeout(timer);
        controller?.abort();
        controller = undefined;
        connecting.value = false;
        confirmTransport = undefined;
        setRemoteTransport(null);
        answer = undefined;
        submitted = connected = checking = busy.value = false;
        if (!keepForm) password.value = newPassword.value = '';
        pin.value = code.value = '';
        challenge.value = undefined;
    }

    function retry() {
        shouldRetry = true;
        clearTimeout(timer);
        if (document.hidden || ending || navigator.onLine === false) return;
        const backoff = RECONNECT_MS[Math.min(++attempts, RECONNECT_MS.length - 1)];
        const delay = page.value === 'waitingForPair' ? 3000 : backoff;
        // The network can drop during backoff. Use the same checks as a foreground wake.
        timer = setTimeout(resume, delay);
    }

    function failed(error: unknown, signal: AbortSignal) {
        if (signal.aborted) return;
        // The gateway bounds pre-login time. Keep an idle form in this tab
        // without opening another connection until its owner presses Submit.
        if (page.value === 'member' && !liveAccount) {
            if (submitted) {
                clearGuest();
                if (invited.value) inviteRecovery.value ??= 'offer';
                problem.value = 'The connection closed. Check that the Mac is awake and try again.';
            } else if (busy.value) problem.value = 'Couldn’t reconnect. Check that the Mac is awake and try again.';
            stop(!submitted);
            return;
        }
        stop();
        page.value = 'unavailable';
        if (error instanceof WorkspaceDenied) {
            needsPairing.value = error.pairingRequired;
            problem.value = error.message;
            return;
        }
        if (error instanceof LinkError) {
            if (error.code === 'too_many_connections') {
                elsewhere.value = true;
                problem.value = 'This Mac is already open in another tab. Close that tab to continue here.';
                return;
            }
            if (error.code === 'offer_unavailable') {
                page.value = 'waitingForPair';
                problem.value = '';
                return retry();
            }
            const guidance: Partial<Record<LinkError['code'], string>> = {
                removed: 'This browser’s pairing is no longer valid. Choose Forget this device here, then Pair a device in Remote access on your Mac.',
                blocked: 'Too many incorrect PINs. In Remote access on your Mac, remove only this browser. Then choose Forget this device here and pair again.',
                offer_expired: 'The pairing code expired. In Remote access on your Mac, choose Pair a device again, then try again here.',
                link_refused: 'Pairing wasn’t approved. Choose Pair a device on your Mac and try again. Only approve if both codes match.',
                code_mismatch: 'The codes didn’t match. Cancel pairing on your Mac and start again with a new code.',
                remote_off: 'Open Remote access in OR3 Settings on your Mac. Turn it on for this server, then try again.',
                version_unsupported: 'Update OR3 on your Mac, then reload this page.',
            };
            const message = guidance[error.code];
            if (message) {
                needsPairing.value = error.code === 'removed' || error.code === 'blocked';
                problem.value = message;
                return;
            }
        }
        if (error instanceof DirectoryError && error.status === 404) {
            problem.value = 'This address is unavailable. Open Remote access on your Mac and copy the current link.';
            return;
        }
        if (error instanceof DirectoryError && error.status === 429) {
            problem.value = 'Too many attempts. Wait a minute, then try again.';
            return;
        }
        if (error instanceof DirectoryError && [400, 403].includes(error.status)) {
            page.value = 'private';
            problem.value = 'Sign in again with the OR3 account connected to this Mac. Finish approval in this browser tab.';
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
        if (confirmTransport) {
            confirmTransport();
            confirmTransport = undefined;
            // A replacement can become usable well after the browser's online event.
            if (started && !document.hidden) window.dispatchEvent(new Event('or3:remote-workspace-reconnected'));
        }
        connectedOwner.value = role === 'owner' ? { email: identity.user.email } : undefined;
        page.value = document.hidden ? 'connecting' : 'workspace';
        busy.value = false;
        attempts = 0;
        problem.value = email.value = password.value = newPassword.value = '';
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
        if (response.status === 403) {
            const denial = await response.json() as { pairingRequired?: boolean } | null;
            throw new WorkspaceDenied(role === 'owner' && denial?.pairingRequired === true);
        }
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
        canCreatePasskey.value = request.lock.state === 'setup' && passkey;
        usePin.value = request.lock.state === 'locked' ? request.lock.method === 'pin' : !passkey;
        problem.value = request.error ?? '';
        challenge.value = request;
        page.value = 'unlock';
        busy.value = false;
        return new Promise<ChallengeAnswer>((resolve) => { answer = resolve; });
    }

    function createPasskey() {
        if (busy.value || !canCreatePasskey.value || challenge.value?.lock.state !== 'setup') return;
        pin.value = problem.value = '';
        usePin.value = false;
        void unlock();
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
        problem.value = '';
        pluginNotice.value = session.memberPluginNotice === true;
        allowRegistration.value = session.registrationMode === 'open';
        invited.value = signup.value = false;
        inviteRecovery.value = undefined;
        if (fragment.invite) {
            const response = await remoteRequest('auth.invite', { code: fragment.invite },
                AbortSignal.any([signal, AbortSignal.timeout(checkMs)]));
            signal.throwIfAborted();
            // A failed lookup leaves the one-time link in memory for the next connection.
            if (!response.ok && response.status !== 403) throw new Error('Invitation unavailable');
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

    function switchInvitationMode() {
        if (busy.value || !inviteRecovery.value) return;
        password.value = newPassword.value = problem.value = '';
        inviteRecovery.value = inviteRecovery.value === 'offer' ? 'signin' : 'offer';
    }

    async function submit() {
        if (page.value !== 'member' || busy.value || ending) return;
        if (returning.value && newPassword.value === password.value) {
            problem.value = 'Choose a different password.';
            return;
        }
        const revision = formRevision;
        const { signal } = controller ??= new AbortController();
        busy.value = true;
        problem.value = '';
        try {
            if (!connected) {
                const info = await directory<RemoteBootstrap>('bootstrap', undefined, signal);
                signal.throwIfAborted();
                // Bootstrap also reports private while the Mac is asleep. Nothing has been sent yet.
                if (info.mode !== 'shared') throw new Error('Sharing unavailable');
                if (info.hostKey !== guestHost?.hostKey || info.revision !== guestHost?.revision) {
                    stop();
                    page.value = 'unavailable';
                    problem.value = 'Sharing has changed. Try again to check access.';
                    return;
                }
                const pipe = await openGuest(info, signal);
                if (signal.aborted) return pipe.close();
                attach(pipe, signal);
                connected = true;
                // A slow reconnect can outlive the form the user actually submitted.
                if (revision !== formRevision) {
                    problem.value = 'Your details changed. Review them and try again.';
                    return;
                }
            }
            submitted = true;
            const result = await remoteRequest(creating.value ? 'auth.signup' : 'auth.signin', {
                email: email.value.trim(), password: password.value,
                ...(invited.value && inviteRecovery.value !== 'signin' && { code: fragment.invite }),
                ...(returning.value && { newPassword: newPassword.value }),
            }, AbortSignal.any([signal, AbortSignal.timeout(30_000)]));
            const payload = await result.json() as Session & { statusMessage?: string; clientDiscarded?: boolean; invitationRequired?: boolean };
            signal.throwIfAborted();
            if (!result.ok) {
                if (invited.value) inviteRecovery.value ??= 'offer';
                if (payload.clientDiscarded === true) {
                    stop();
                    clearGuest();
                    if (payload.invitationRequired === true) {
                        problem.value = 'Ask the host for a new invitation and use your current password.';
                        return;
                    }
                    problem.value = result.status === 403
                        ? 'Check that your original personal workspace is active on the Mac and has no other members. Then sign in again.'
                        : 'Sign in again to continue.';
                    return;
                }
                problem.value = payload.statusMessage || 'Check your email and password and try again.';
                return;
            }
            fragment.invite = null;
            accept(payload, signal);
        } catch (error) { failed(error, signal); }
        finally { if (!signal.aborted) submitted = busy.value = false; }
    }

    async function owner() {
        if (busy.value || !cloudOrigin) return;
        stop();
        page.value = 'private';
        const { signal } = controller = new AbortController();
        busy.value = true;
        try { await authorizeOwner(cloudOrigin, signal); }
        catch (error) { failed(error, signal); }
    }

    function attach(pipe: MessagePipe, signal: AbortSignal) {
        confirmTransport = setRemoteTransport(pipe, role === 'member');
        void pipe.closed.then(() => failed(undefined, signal));
    }

    // Bootstrap intentionally presents a sleeping shared Mac as private.
    // Recheck only public availability, never a saved owner session.
    const canCheckSharing = computed(() => page.value === 'private' && !role && !fragment.invite);
    async function connect(sharing?: 'manual' | 'wake') {
        if (sharing && (!canCheckSharing.value || busy.value)) return;
        // The retry screen stays visible during backoff and slow automatic attempts.
        if (ending || connecting.value) return;
        stop();
        connecting.value = true;
        needsPairing.value = elsewhere.value = shouldRetry = false;
        if (!attempts && !sharing) {
            page.value = 'connecting';
            problem.value = '';
        }
        const { signal } = controller = new AbortController();
        try {
            const info = await directory<RemoteBootstrap>('bootstrap', undefined, signal);
            signal.throwIfAborted();
            cloudOrigin = info.cloudOrigin;
            if (sharing) {
                if (info.mode !== 'shared') {
                    if (sharing === 'manual') problem.value = 'Check that the Mac is awake and sharing is on.';
                    return;
                }
                role = 'member';
                problem.value = '';
                page.value = 'connecting';
            }
            if (fragment.device) {
                const id = fragment.device;
                fragment.device = null;
                // A lost one-use approval reply must not route an owner into
                // member registration when the next device check has no cookie.
                if (!fragment.invite) role = 'owner';
                const approval = fragment.approval;
                fragment.approval = null;
                await finishOwner(id, approval, signal);
            }
            let device: RemoteDevice | undefined;
            if (role !== 'member' && !fragment.invite && location.hash !== '#signed-out') {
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
                if (liveAccount) return leave(false, true);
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
                guestHost = info;
            }
            if (signal.aborted) return pipe.close();
            attach(pipe, signal);
            const session = await sessionRead(signal);
            signal.throwIfAborted();
            connected = true;
            if (session.session?.authenticated || role === 'owner') accept(session, signal);
            else await member(session, signal);
        } catch (error) {
            if (sharing && !role && !signal.aborted) {
                problem.value = 'Couldn’t check member access. Check your connection and try again.';
            } else failed(error, signal);
        } finally { if (!signal.aborted) connecting.value = false; }
    }

    async function leave(forget: boolean, reauthenticate = false) {
        if (ending) return;
        ending = true;
        page.value = 'connecting';
        stop();
        clearGuest();
        await Promise.allSettled([
            ...(role === 'owner' && !reauthenticate ? [directory('device/logout', {})] : []),
            ...(forget ? [forgetOwner()] : []),
            ...(started ? [cleanup()] : []),
        ]);
        // Signing out as a member must never silently open an unlocked owner
        // session on the same browser. Reauthentication keeps the approved link.
        history.replaceState(null, '', reauthenticate ? '/#owner' : '/#signed-out');
        location.reload();
    }
    const end = () => leave(false);
    const forget = () => leave(true);
    function resume() {
        if (document.hidden) {
            if (page.value === 'workspace') page.value = 'connecting';
            clearTimeout(timer);
        } else if (liveAccount && controller) void check();
        else if (canCheckSharing.value && navigator.onLine !== false) void connect('wake');
        else if (!controller && shouldRetry && navigator.onLine !== false) void connect();
    }
    onMounted(() => {
        if (location.hash === '#owner') role = 'owner';
        if (location.pathname === '/openrouter-callback') {
            const attempt = readOpenRouterPkceAttempt();
            if (attempt?.remote?.member === true && !attempt.consumed && attempt.remote.expires > Date.now()
                && isCurrentOpenRouterPkceAttempt(attempt)
                && (attempt.callback || new URLSearchParams(location.search).get('state') === attempt.state)) role = 'member';
        }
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
        page, elsewhere, needsPairing, problem, busy, connecting, code, connectedOwner, challenge, usePin, pin, signup, invited, allowRegistration, pluginNotice, email, password, newPassword,
        connect: () => connect(), canCheckSharing, checkSharing: () => connect('manual'),
        owner, unlock, canCreatePasskey, createPasskey, submit, end, forget, creating, returning, inviteRecovery, switchInvitationMode,
    };
}
