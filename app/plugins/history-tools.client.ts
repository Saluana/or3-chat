import { registerDeferredBootTask } from '~/utils/deferred-boot';

export default defineNuxtPlugin((nuxtApp) => {
    const dispose = registerDeferredBootTask('tools', async () => {
        const { registerHistoryTools } = await import('~/utils/chat/history-tools');
        try {
            return registerHistoryTools();
        } catch (error) {
            console.warn('[history-tools] History retrieval is unavailable.', error);
        }
    });
    nuxtApp?.vueApp?.onUnmount?.(dispose);
    if (import.meta.hot) import.meta.hot.dispose(dispose);
});
