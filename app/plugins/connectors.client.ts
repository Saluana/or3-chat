import { isRemoteAccess } from '~/utils/remote-access';
import { defineNuxtPlugin } from '#app';
import { computed, watch } from 'vue';
import { useSessionContext, type SessionPayload } from '~/composables/auth/useSessionContext';
import { registerDeferredBootTask } from '~/utils/deferred-boot';

export default defineNuxtPlugin((nuxtApp) => {
    if (isRemoteAccess()) return;
    const cloud = useRuntimeConfig().public.ssrAuthEnabled === true;
    const session = cloud ? useSessionContext() : undefined;
    const dispose = registerDeferredBootTask('tools', async () => {
        const [{ startCloudConnectors }, { startConnectors }] = await Promise.all([
            import('~/utils/connectors/cloud-client'),
            import('~/composables/connectors/useConnectors'),
        ]);
        const scope = (payload: SessionPayload | null) => {
            const identity = payload?.session;
            return payload?.deviceConnectorsAllowed && identity?.authenticated && identity.user?.id && identity.workspace?.id
                ? JSON.stringify([identity.provider, identity.user.id, identity.workspace.id])
                : undefined;
        };
        let activeDispose = () => {};
        const stopWatching = session && watch(() => scope(session.data.value), (key) => {
            activeDispose();
            const workspaceId = session.data.value?.session?.workspace?.id;
            activeDispose = key && workspaceId
                ? startConnectors(true, {
                      ownerKey: key,
                      workspaceId,
                      recheck: async () => scope((await session.refresh({ dedupe: 'defer' })) ?? null) === key,
                  })
                : startCloudConnectors(computed(() => session.data.value?.session ?? null));
        }, { immediate: true, flush: 'sync' });
        if (!session) activeDispose = startConnectors(false);
        return () => {
            stopWatching?.();
            activeDispose();
        };
    });
    nuxtApp.vueApp.onUnmount(dispose);
    if (import.meta.hot) import.meta.hot.dispose(dispose);
});
