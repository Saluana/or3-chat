/**
 * The Mac app's own screens. A no-op in any other browser. Its name puts it after the development
 * stand-ins, which provide the bridge there.
 */
import type { ThemePlugin } from '~/theme/_shared/types';
import { registerDesktopApp } from '~/features/desktop/register';

export default defineNuxtPlugin((nuxtApp) => {
    const dispose = registerDesktopApp(
        useRouter(),
        nuxtApp.isHydrating ? run => { nuxtApp.hooks.hookOnce('app:suspense:resolve', run); } : undefined,
        nuxtApp.$theme as ThemePlugin | undefined,
    );
    nuxtApp.vueApp.onUnmount(dispose);
    if (import.meta.hot) import.meta.hot.dispose(dispose);
});
