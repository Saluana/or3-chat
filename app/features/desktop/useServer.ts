/** The OR3 server behind the workspace window. The Mac app does the asking and the signing in, and we show it. */
import { computed, onMounted, ref } from 'vue';
import type { ServerRequest, ServerStatus } from '../../../packages/agent-link/src/contract';
import { desktopBridge } from './shell';
import { finishWelcome } from './start';

export const USUAL_ORIGIN = 'https://or3.chat';
export const hostOf = (origin: string) => origin.replace(/^https?:\/\//, '');

export function serverProblem({ problem, origin, movedTo = '' }: ServerStatus): string {
    const host = hostOf(origin);
    switch (problem) {
        case undefined:
        case 'cancelled': return '';
        case 'address': return 'That isn’t an address. Try something like chat.example.com.';
        case 'unreachable': return `Can’t reach ${host}.`;
        case 'insecure': return `${host} has no secure connection, so OR3 won’t use it.`;
        case 'not_or3': return `OR3 isn’t running at ${host}.`;
        case 'moved': return `${host} now sends people to ${hostOf(movedTo)}.`;
        case 'sign_in': return 'Signing in didn’t finish.';
    }
}

export function useServer() {
    const bridge = desktopBridge();
    const status = ref<ServerStatus>();
    /** What the last try ran into. It may be about another address than the server in use. */
    const failed = ref<ServerStatus>();
    const doing = ref<'' | 'checking' | 'signing-in' | 'busy'>('');
    let tries = 0;

    async function ask(request: ServerRequest) {
        try {
            return await bridge?.server(request);
        } catch {
            return undefined;
        }
    }
    async function refresh() {
        status.value = await ask({ action: 'status' }) ?? status.value;
    }
    /** Checks the address, then opens the browser. True once the workspace is on screen. */
    async function signIn(address?: string): Promise<boolean> {
        const mine = ++tries;
        failed.value = undefined;
        doing.value = 'checking';
        const found = await ask({ action: 'check', ...(address !== undefined && { address }) });
        if (mine !== tries) return false;
        let result = found;
        if (found && !found.problem) {
            doing.value = 'signing-in';
            result = await ask({ action: 'signIn', address: found.origin });
            if (mine !== tries) return false;
        }
        doing.value = '';
        if (!result || result.problem) {
            failed.value = result ?? { origin: '', inUse: false, old: false, problem: 'sign_in' };
            return false;
        }
        finishWelcome();
        await refresh();
        return true;
    }
    function cancel() {
        tries++;
        doing.value = '';
        void ask({ action: 'cancel' });
    }
    /** Opens the workspace. After a problem it looks first, so a failure stays on this screen. */
    async function open() {
        failed.value = undefined;
        if (status.value?.problem) {
            doing.value = 'checking';
            const found = await ask({ action: 'check' });
            doing.value = '';
            if (!found || found.problem) {
                failed.value = found;
                return false;
            }
        }
        await ask({ action: 'open' });
        await refresh();
        return true;
    }
    async function forget() {
        doing.value = 'busy';
        await ask({ action: 'forget' });
        doing.value = '';
        await refresh();
    }
    onMounted(refresh);

    return {
        status, failed, doing, refresh, signIn, cancel, open, forget,
        host: computed(() => hostOf(status.value?.origin ?? USUAL_ORIGIN)),
        inUse: computed(() => status.value?.inUse === true),
        /** Most people never need to see an address. */
        usual: computed(() => (status.value?.origin ?? USUAL_ORIGIN) === USUAL_ORIGIN),
        problem: computed(() => failed.value ? serverProblem(failed.value) : ''),
    };
}
export type Server = ReturnType<typeof useServer>;
