import { defineNuxtPlugin } from '#app';
import { addCollection, type IconifyJSON } from '@iconify/vue';
import { sharedThemeIconCollection } from '#build/or3/theme-icons';
import {
    IconRegistry,
    iconRegistry,
} from '~/theme/_shared/icon-registry';

let sharedIconsRegistered = false;

export default defineNuxtPlugin((nuxtApp) => {
    if (import.meta.client && !sharedIconsRegistered && sharedThemeIconCollection) {
        addCollection(sharedThemeIconCollection as IconifyJSON);
        sharedIconsRegistered = true;
    }
    const requestRegistry = import.meta.server
        ? ((nuxtApp as unknown as { $iconRegistry?: IconRegistry })
              .$iconRegistry ?? new IconRegistry())
        : iconRegistry;

    // Client hydration runs before theme loading in 90.theme.client.ts.
    if (import.meta.server) {
        nuxtApp.hook('app:rendered', () => {
            nuxtApp.payload.iconRegistry = requestRegistry.hydrationState(nuxtApp.$theme?.availableThemes);
        });
    }

    if (
        import.meta.server &&
        (nuxtApp as unknown as { $iconRegistry?: IconRegistry }).$iconRegistry
    ) {
        return;
    }

    return {
        provide: {
            iconRegistry: requestRegistry,
        },
    };
});
