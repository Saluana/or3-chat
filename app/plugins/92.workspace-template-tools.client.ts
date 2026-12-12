import { getCurrentScope, onScopeDispose } from 'vue';
import { registerDeferredBootTask } from '~/utils/deferred-boot';

export default defineNuxtPlugin((nuxtApp) => {
    const config = useRuntimeConfig().public;
    if (!config.ssrAuthEnabled) return;
    const dispose = registerDeferredBootTask('tools', async () => {
        const { registerWorkspaceTemplateTools } = await import('~/utils/chat/workspace-template-tools');
        return registerWorkspaceTemplateTools();
    });
    if (getCurrentScope()) onScopeDispose(dispose);
    nuxtApp.vueApp.onUnmount(dispose);
    if (import.meta.hot) import.meta.hot.dispose(dispose);
});
