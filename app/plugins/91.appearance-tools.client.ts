import { getCurrentScope, onScopeDispose } from 'vue';
import { useUserThemeOverrides } from '~/core/theme/useUserThemeOverrides';
import { registerDeferredBootTask } from '~/utils/deferred-boot';

export default defineNuxtPlugin((nuxtApp) => {
    const themeOverrides = useUserThemeOverrides();
    const dispose = registerDeferredBootTask('tools', async () => {
        const { registerAppearanceTools } = await import('~/utils/chat/appearance-tools');
        return registerAppearanceTools(themeOverrides);
    });
    if (getCurrentScope()) onScopeDispose(dispose);
    nuxtApp.vueApp.onUnmount(dispose);
    if (import.meta.hot) import.meta.hot.dispose(dispose);
});
