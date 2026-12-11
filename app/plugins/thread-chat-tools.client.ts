import { registerDeferredBootTask } from '~/utils/deferred-boot';

export default defineNuxtPlugin((nuxtApp) => {
    const dispose = registerDeferredBootTask('tools', async () => {
        const { registerThreadChatTools } = await import('~/utils/chat/thread-chat-tools');
        return registerThreadChatTools();
    });
    nuxtApp.vueApp.onUnmount(dispose);
    if (import.meta.hot) import.meta.hot.dispose(dispose);
});
