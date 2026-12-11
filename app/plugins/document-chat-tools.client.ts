import { registerDeferredBootTask } from '~/utils/deferred-boot';

export default defineNuxtPlugin((nuxtApp) => {
    const dispose = registerDeferredBootTask('tools', async () => {
        const { registerDocumentChatTools } = await import('~/utils/documents/document-chat-tools');
        return registerDocumentChatTools();
    });
    nuxtApp.vueApp.onUnmount(dispose);
    if (import.meta.hot) import.meta.hot.dispose(dispose);
});
