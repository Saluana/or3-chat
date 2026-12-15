import { getCurrentScope, onScopeDispose } from 'vue';
import { useRuntimeConfig } from '#imports';
import { registerDeferredBootTask } from '~/utils/deferred-boot';

export default defineNuxtPlugin(nuxtApp => {
    if (useRuntimeConfig().public.ssrAuthEnabled !== true) return;
    const dispose = registerDeferredBootTask('tools', async () => {
        const { registerHomeWidgetTools } = await import('~/utils/chat/home-widget-tools');
        return registerHomeWidgetTools();
    });
    if (getCurrentScope()) onScopeDispose(dispose);
    nuxtApp.vueApp.onUnmount(dispose);
    if (import.meta.hot) import.meta.hot.dispose(dispose);
});
