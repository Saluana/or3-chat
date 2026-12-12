import { watch, type Ref } from 'vue';
import { useSessionContext } from '~/composables/auth/useSessionContext';

const statePattern = /^[A-Za-z0-9_-]{43}$/;
const uuidPattern = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

function waitForCloudOwner(cloudCalendarOwner: Ref<string | undefined>, signal: AbortSignal) {
    if (cloudCalendarOwner.value || signal.aborted) return Promise.resolve();
    return new Promise<void>(resolve => {
        const stop = watch(cloudCalendarOwner, value => { if (value) finish(); });
        const finish = () => {
            stop();
            signal.removeEventListener('abort', finish);
            resolve();
        };
        signal.addEventListener('abort', finish, { once: true });
    });
}

export default defineNuxtPlugin(nuxtApp => {
    if (useRuntimeConfig().public.ssrAuthEnabled !== true) return;
    const router = useRouter();
    const toast = useToast();
    const session = useSessionContext({ autoLoad: false });
    const controller = new AbortController();
    nuxtApp.vueApp.onUnmount(() => controller.abort());

    nuxtApp.hook('app:mounted', async () => {
        const route = router.currentRoute.value;
        const { query } = route;
        const outcome = query['connector-sign-in'];
        if (!['connected', 'incomplete', 'cancelled', 'vault-unavailable', 'pending'].some(value => value === outcome) ||
            !/^\/(?:chat(?:\/[A-Za-z0-9_-]{1,128})?)?$/.test(route.path)) return;
        const readRecovery = query['connector-read-recovery'] !== undefined;
        const incomplete = () => toast.add({ title: 'Connector sign-in didn’t finish',
            description: 'Open Connectors and try signing in again.', color: 'error' });
        const reportFailure = (value: unknown) => {
            if (value === 'cancelled') toast.add({ title: 'Connector sign-in cancelled',
                description: 'No connection was saved.', color: 'neutral' });
            else if (value === 'vault-unavailable') toast.add({ title: 'Couldn’t save the connector sign-in',
                description: 'Secure storage is temporarily unavailable. Try again shortly.', color: 'error' });
            else incomplete();
        };

        // The chat read recovery component owns its own nonce and return data.
        if (!readRecovery) {
            const next = { ...query };
            delete next['connector-sign-in'];
            delete next['connector-return'];
            delete next['connector-id'];
            // Do not make mount wait for a replacement navigation or connector network I/O.
            void router.replace({ path: route.path, query: next, hash: route.hash }).catch(() => undefined);
        }
        if (outcome !== 'connected' && outcome !== 'pending') {
            reportFailure(outcome);
            return;
        }

        const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(25_000)]);
        void (async () => {
            const { cloudCalendarOwner, confirmConnectorSignIn, finishPendingConnectorSignIn } =
                await import('~/utils/connectors/cloud-client');
            if (controller.signal.aborted) return;
            let id = query['connector-id'];
            let phase: unknown = outcome;
            if (phase === 'pending') {
                const state = query['connector-return'];
                if (typeof state !== 'string' || !statePattern.test(state)) { incomplete(); return; }
                if (!cloudCalendarOwner.value && session.data.value?.session?.authenticated !== true)
                    await session.refresh({ dedupe: 'defer' });
                await waitForCloudOwner(cloudCalendarOwner, signal);
                if (signal.aborted) { if (!controller.signal.aborted) incomplete(); return; }
                const result = await finishPendingConnectorSignIn(state, signal);
                phase = result.outcome;
                id = result.id;
            }
            if (phase !== 'connected') { reportFailure(phase); return; }
            if (typeof id !== 'string' || !uuidPattern.test(id)) { incomplete(); return; }
            await waitForCloudOwner(cloudCalendarOwner, signal);
            const connection = await confirmConnectorSignIn(id, signal, !readRecovery);
            if (controller.signal.aborted) return;
            if (connection?.toolsReady) toast.add({ title: connection.name + ' connected', color: 'success' });
            else if (connection) toast.add({ title: connection.name + ' signed in, but tools aren’t ready',
                description: 'Open Connectors and retry Test. If you don’t manage this workspace, ask an owner to check the connector.', color: 'warning' });
            else toast.add({ title: 'Couldn’t confirm the connection',
                description: 'Open Connectors to check its status before signing in again.', color: 'warning' });
        })().catch(() => { if (!controller.signal.aborted) incomplete(); });
    });
});
