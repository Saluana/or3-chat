import { getCurrentScope, onScopeDispose } from 'vue';
import { registerDeferredBootTask } from '~/utils/deferred-boot';

export default defineNuxtPlugin((nuxtApp) => {
    const dispose = registerDeferredBootTask('tools', async () => {
        const [{ registerMediaPlugin }, { images }] = await Promise.all([
            import('~/utils/or-media/runtime'),
            import('~~/shared/or-media/images'),
        ]);
        return registerMediaPlugin(images);
    });
    if (getCurrentScope()) onScopeDispose(dispose);
    nuxtApp.vueApp.onUnmount(dispose);
    if (import.meta.hot) import.meta.hot.dispose(dispose);
});
