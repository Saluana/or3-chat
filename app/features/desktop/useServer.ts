/** The OR3 server behind the workspace window. The Mac app does the asking and the signing in, and we show it. */
import { computed, onMounted, onScopeDispose, ref, type Ref } from 'vue';
import type { ServerRequest, ServerStatus } from '../../../packages/agent-link/src/contract';
import { desktopBridge } from './shell';
import { askToSignIn, finishSignIn } from './start';

export const USUAL_ORIGIN = 'https://or3.chat';
export const hostOf = (origin: string) => origin.replace(/^https?:\/\//, '');

/** `typed` when the person has just written the address, so that is what to look at. */
export function serverProblem({ problem, origin, movedTo = '' }: ServerStatus, typed = false): string {
    const host = hostOf(origin);
    switch (problem) {
        case undefined:
        case 'cancelled': return '';
        case 'address': return 'That isn’t an address. Try something like chat.example.com.';
        case 'unreachable': return `Can’t reach ${host}. Check ${typed ? 'the address' : 'your connection'} and try again.`;
        case 'insecure': return `${host} has no secure connection, so OR3 won’t use it.`;
        case 'not_or3': return `OR3 isn’t running at ${host}.`;
        case 'moved': return `${host} now sends people to ${hostOf(movedTo)}.`;
        case 'sign_in': return 'Signing in didn’t finish.';
    }
}

/** What the app last said, so each screen opens with it instead of waiting. */
const known = new WeakMap<object, Ref<ServerStatus | undefined>>();
const knownStatus = () => {
    const key = desktopBridge() ?? known;
    const status = known.get(key) ?? ref<ServerStatus>();
    known.set(key, status);
    return status;
};
async function ask(request: ServerRequest) {
    try {
        return await desktopBridge()?.server(request);
    } catch {
        return undefined;
    }
}
/** True only when the app says so just now. No answer counts as signed in, so local chats never stand in for a workspace. */
export async function noServerInUse() {
    return (await ask({ action: 'status' }))?.inUse === false;
}
/** True only when the app says just now that the server chosen to do without is still in use and still failing. */
export async function stillOffline(origin: string) {
    const status = await ask({ action: 'status' });
    return status?.inUse === true && !!status.problem && status.origin === origin;
}
export async function readServer() {
    const status = knownStatus();
    status.value = await ask({ action: 'status' }) ?? status.value ?? { origin: USUAL_ORIGIN, inUse: false, old: false };
}

export function useServer() {
    const status = knownStatus();
    /** What the last try ran into. It may be about another address than the server in use. */
    const failed = ref<ServerStatus>();
    const typed = ref(false);
    const doing = ref<'' | 'checking' | 'signing-in' | 'starting' | 'busy'>('');
    let tries = 0;

    /** Checks the address, then opens the browser. True once the workspace is on screen. */
    async function signIn(address?: string): Promise<boolean> {
        const mine = ++tries;
        failed.value = undefined;
        typed.value = address !== undefined;
        doing.value = 'checking';
        const found = await ask({ action: 'check', ...(address !== undefined && { address }) });
        if (mine !== tries) return false;
        let result = found;
        if (found && !found.problem) {
            doing.value = 'signing-in';
            result = await ask({ action: 'signIn', address: found.origin });
            if (mine !== tries) return false;
        }
        return complete(result);
    }
    async function startLocal() {
        if (doing.value) return false;
        const mine = ++tries;
        failed.value = undefined;
        typed.value = false;
        doing.value = 'starting';
        const result = await desktopBridge()?.startLocalServer?.().catch(() => undefined);
        if (mine !== tries) return false;
        if (!result?.inUse && !result?.problem) return complete(undefined);
        return complete(result);
    }
    async function complete(result: ServerStatus | undefined) {
        doing.value = '';
        if (!result || result.problem) {
            failed.value = result ?? { origin: '', inUse: false, old: false, problem: 'sign_in' };
            return false;
        }
        finishSignIn();
        await readServer();
        return true;
    }
    function abandonCheck() {
        tries++;
        doing.value = '';
    }
    function cancel() {
        abandonCheck();
        void ask({ action: 'cancelServer' });
    }
    /** Going elsewhere drops the try, so a late answer can't change servers behind the person's back. */
    function leave() {
        if (doing.value === 'signing-in' || doing.value === 'starting') cancel();
        else if (doing.value === 'checking') abandonCheck();
    }
    // Closing Settings lets a sign-in already in the browser finish.
    onScopeDispose(() => {
        if (doing.value === 'starting') cancel();
        if (doing.value === 'checking') abandonCheck();
    });
    /** Opens the workspace. After a problem it looks first, so a failure stays on this screen. */
    async function open() {
        leave();
        const mine = ++tries;
        failed.value = undefined;
        if (status.value?.problem) {
            doing.value = 'checking';
            const found = await ask({ action: 'check' });
            if (mine !== tries) return false;
            if (!found || found.problem) {
                doing.value = '';
                failed.value = found ?? status.value;
                return false;
            }
        }
        doing.value = 'checking';
        const opened = await ask({ action: 'open' });
        if (mine !== tries) return false;
        doing.value = '';
        if (!opened || opened.problem) {
            failed.value = opened ?? status.value;
            return false;
        }
        await readServer();
        return mine === tries;
    }
    /**
     * Opens an agent's chat beside the person's other chats. True once the app has dealt with it, also when
     * the person said no. False when there is no workspace that can.
     */
    async function openChat(threadId: string) {
        return !!await ask({ action: 'open', threadId });
    }
    async function forget() {
        doing.value = 'busy';
        await ask({ action: 'forget' });
        doing.value = '';
        await readServer();
        if (!status.value?.inUse) askToSignIn();
    }
    onMounted(readServer);

    return {
        status, failed, doing, refresh: readServer, signIn, startLocal, cancel, abandonCheck, leave, open, openChat, forget,
        host: computed(() => hostOf(status.value?.origin ?? USUAL_ORIGIN)),
        inUse: computed(() => status.value?.inUse === true),
        /** Most people never need to see an address. */
        usual: computed(() => (status.value?.origin ?? USUAL_ORIGIN) === USUAL_ORIGIN),
        problem: computed(() => failed.value ? serverProblem(failed.value, typed.value) : ''),
    };
}
export type Server = ReturnType<typeof useServer>;
