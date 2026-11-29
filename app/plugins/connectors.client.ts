import { startConnectors } from '~/composables/connectors/useConnectors';

export default defineNuxtPlugin(() => {
    const stop = startConnectors(useRuntimeConfig().public.ssrAuthEnabled === true);
    if (import.meta.hot) import.meta.hot.dispose(stop);
});
