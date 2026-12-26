import { tv } from '@nuxt/ui/runtime/utils/tv.js';
import { holdHydration } from '~/utils/hydration-gate';
import { yieldToMain } from '~/utils/yield-to-main';

export default defineNuxtPlugin((nuxtApp) => {
    if (nuxtApp.isHydrating) {
        holdHydration(new Promise<void>(resolve => {
            nuxtApp.hooks.hookOnce('app:suspense:resolve', () => { void yieldToMain().then(resolve); });
        }));
    }
    nuxtApp.hook('app:beforeMount', async () => {
        await yieldToMain();
        // Build the shared Tailwind class map here, not inside the first button.
        tv({ base: 'px-1' })({ class: 'px-2' });
        await yieldToMain();
    });
    nuxtApp.hook('app:mounted', () => yieldToMain());
});
