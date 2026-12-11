import { registerDeferredBootTask } from '~/utils/deferred-boot';

export default defineNuxtPlugin((nuxtApp) => {
    const dispose = registerDeferredBootTask('tools', async () => {
        const { registerWorkspaceChatTools } = await import('~/utils/chat/workspace-chat-tools');
        return registerWorkspaceChatTools();
    });
    nuxtApp.vueApp.onUnmount(dispose);
    if (import.meta.hot) import.meta.hot.dispose(dispose);
});
