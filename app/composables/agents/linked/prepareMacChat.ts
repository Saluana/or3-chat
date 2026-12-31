/**
 * The Mac app's "Open chat": gets this workspace ready to show a chat before the app names it.
 * It asks for what is missing, one time, and says why when it can't. The computer still decides.
 */
import { nextTick, type ComputedRef } from 'vue';
import type { useSessionContext } from '~/composables/auth/useSessionContext';
import { getActiveWorkspaceId } from '~/db/client';
import type { LinkedConnection } from '../linkedTransport';
import { agentScope, type AgentSession } from '../useAgentSession';
import type { LinkedDevice } from './useLinkedDevice';

/** How long a connection may take once the computer has allowed it. */
const READY_MS = 15_000;
const STEP_MS = 250;
const pause = () => new Promise<void>(done => setTimeout(done, STEP_MS));

export interface MacChatOptions {
    /** Only deployments with server accounts need an authenticated workspace. */
    auth?: Pick<ReturnType<typeof useSessionContext>, 'data' | 'pending' | 'refresh'>;
    session: AgentSession;
    visible: ComputedRef<boolean>;
    /** The personal or server answer isn't in yet. */
    undecided: ComputedRef<boolean>;
    instanceOff: ComputedRef<boolean>;
    userEnabled: ComputedRef<boolean>;
    managedLocal?: boolean;
    confirmEnable?(): Promise<boolean>;
    setUserEnabled(enabled: boolean): Promise<void>;
    refreshPolicy(): Promise<void>;
    connection(): LinkedConnection | undefined;
    device(): LinkedDevice | undefined;
    revealUnlock(): Promise<() => boolean>;
    say(message: string): void;
}

export function createMacChatPreparer(options: MacChatOptions) {
    const { auth, session, visible, say } = options;
    let pending: { scope: string; result: Promise<boolean> } | undefined;

    const identity = () => {
        const account = auth?.data.value?.session;
        return account?.authenticated && account.user?.id && account.workspace?.id
            ? `${account.user.id}|${account.workspace.id}` : null;
    };

    async function run(initialScope: string, owner: string | null | undefined): Promise<boolean> {
        const changed = 'Your workspace changed. Choose Open chat again.';
        const signIn = 'Sign in to this workspace first.';
        let scope = initialScope;
        if (auth) {
            // Only an unresolved first load may supply a previously unknown identity.
            if (auth.pending.value || !auth.data.value) {
                try {
                    await auth.refresh({ dedupe: 'defer' });
                } catch {
                    say(identity() ? 'Couldn’t check your session. Choose Open chat again.' : signIn);
                    return false;
                }
            }
            const current = identity();
            if (!current || owner === null) {
                say(signIn);
                return false;
            }
            if (owner && current !== owner) {
                say(changed);
                return false;
            }
            scope = current;
            // The workspace database can open a little later than the session.
            for (let waited = 0; !getActiveWorkspaceId() && identity() === scope && waited < READY_MS; waited += STEP_MS) {
                await pause();
            }
        }
        const same = () => agentScope() === scope && (!auth || (identity() === scope && !!getActiveWorkspaceId()));
        const no = (message: string) => {
            say(auth && !identity() ? signIn : same() ? message : changed);
            return false;
        };
        if (!same()) return no('');
        const connection = options.connection();
        const device = options.device();
        if (!connection || !device) return no('Reload this page, then choose Open chat again.');

        await options.refreshPolicy();
        for (let waited = 0; same() && options.undecided.value && waited < READY_MS; waited += STEP_MS) await pause();
        if (!same()) return no('');
        if (options.undecided.value) return no('Agents isn’t available here yet. Check your connection and try again.');
        if (options.instanceOff.value) return no('Agents is turned off on this server. Ask its owner to turn it on.');
        // Older versions saved false even for unrelated preferences. It could
        // also be a deliberate opt-out, so only change it with explicit consent.
        if (options.managedLocal && !options.userEnabled.value) {
            if (!await options.confirmEnable?.()) return false;
            if (!same()) return no('');
            await options.refreshPolicy();
            if (!same()) return no('');
            // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition -- refreshPolicy can change this ref while consent is pending.
            if (options.instanceOff.value) return no('Agents is turned off on this server. Ask its owner to turn it on.');
        }
        if (!options.userEnabled.value) await options.setUserEnabled(true);
        await nextTick();
        const allowed = () => same() && visible.value;
        if (!allowed()) return no('Agents isn’t available here yet. Check your connection and try again.');

        const link = async () => {
            if (!allowed()) return false;
            // A workspace switch or switching Agents off takes the question back.
            const guard = setInterval(() => { if (!allowed()) device.cancelLinking(); }, STEP_MS);
            try {
                return await device.link(allowed);
            } finally {
                clearInterval(guard);
            }
        };
        const refused = () => no(device.linking.step === 'failed' ? device.linking.message
            : 'Permission wasn’t given. Choose Open chat to try again.');
        /** False when it can't connect, also when the computer turns out to have removed this link. */
        const ready = async () => {
            // Kick an idle saved link once. The session owns subsequent retries and backoff.
            for (let waited = 0; waited < READY_MS && allowed(); waited += STEP_MS) {
                const { status, readingLocked } = session.state;
                if (readingLocked) break;
                if (status === 'ready') return session.refresh();
                if (!await connection.saved()) break;
                if (waited === 0 && allowed() && session.state.status === status &&
                    (status === 'idle' || status === 'disabled' || status === 'unavailable')) {
                    void session.connect();
                }
                await pause();
            }
            return false;
        };

        const reused = !!await connection.saved();
        if (!reused && !await link()) return refused();
        let ok = await ready();
        if (!ok && reused && allowed() && !await connection.saved()) {
            if (!await link()) return refused();
            ok = await ready();
        }
        const readingLocked = () => session.state.readingLocked;
        if (readingLocked() && allowed()) {
            // Keep the original request on the Mac until the person unlocks this workspace.
            const stillOpen = await options.revealUnlock();
            const deadline = Date.now() + 90_000;
            while (readingLocked()) {
                if (!allowed() || !stillOpen() || Date.now() >= deadline) return false;
                await pause();
            }
            if (!allowed() || !stillOpen()) return false;
            ok = await ready();
        }
        if (ok && allowed() && !readingLocked()) return true;
        return no('Couldn’t reach the agents on this Mac. Choose Open chat to try again.');
    }

    /** A second request while one is under way shares it, so there is only ever one question. */
    return function prepare(): Promise<boolean> {
        const scope = agentScope();
        if (pending?.scope === scope) return pending.result;
        // Pin an already open workspace even if the session cache was just cleared.
        const owner = auth?.data.value ? identity() : auth && getActiveWorkspaceId() ? scope : undefined;
        const result = (pending?.result ?? Promise.resolve()).then(() => run(scope, owner)).catch(() => {
            say('Couldn’t open that chat. Choose Open chat to try again.');
            return false;
        });
        const mine = pending = { scope, result };
        void result.finally(() => { if (pending === mine) pending = undefined; });
        return result;
    };
}
