import { computed } from 'vue';
import { useSessionContext } from '~/composables/auth/useSessionContext';
import { startCloudConnectors } from '~/utils/connectors/cloud-client';
import { startConnectors } from '~/composables/connectors/useConnectors';

export default defineNuxtPlugin((nuxtApp) => {
    const cloud = useRuntimeConfig().public.ssrAuthEnabled === true;
    const session = cloud ? useSessionContext() : undefined;
    const stop = session ? startCloudConnectors(computed(() => session.data.value?.session ?? null)) : startConnectors(false);
    nuxtApp.vueApp.onUnmount(stop);
    if (import.meta.hot) import.meta.hot.dispose(stop);
});
