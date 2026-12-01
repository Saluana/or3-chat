import { computed, watch } from 'vue';
import { useSessionContext, type SessionPayload } from '~/composables/auth/useSessionContext';
import { startCloudConnectors } from '~/utils/connectors/cloud-client';
import { startConnectors } from '~/composables/connectors/useConnectors';

export default defineNuxtPlugin((nuxtApp) => {
    const cloud = useRuntimeConfig().public.ssrAuthEnabled === true;
    const session = cloud ? useSessionContext() : undefined;
    const scope = (payload: SessionPayload | null) => {
        const identity = payload?.session;
        return payload?.deviceConnectorsAllowed && identity?.authenticated && identity.user?.id && identity.workspace?.id
            ? JSON.stringify([identity.provider, identity.user.id, identity.workspace.id]) : undefined;
    };
    let dispose = () => {};
    const stopWatching = session && watch(() => scope(session.data.value), key => {
        dispose();
        const workspaceId = session.data.value?.session?.workspace?.id;
        dispose = key && workspaceId ? startConnectors(true, {
            ownerKey: key, workspaceId,
            recheck: async () => scope((await session.refresh({ dedupe: 'defer' })) ?? null) === key,
        }) : startCloudConnectors(computed(() => session.data.value?.session ?? null));
    }, { immediate: true, flush: 'sync' });
    if (!session) dispose = startConnectors(false);
    const stop = () => { stopWatching?.(); dispose(); };
    nuxtApp.vueApp.onUnmount(stop);
    if (import.meta.hot) import.meta.hot.dispose(stop);
});
