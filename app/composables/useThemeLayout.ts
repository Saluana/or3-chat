/**
 * Navigation geometry authored by the active theme (`defineTheme({ layout })`).
 *
 * The rail width is needed in JavaScript as well as CSS: the resizable
 * sidebar measures it and the server writes it into the pre-paint boot
 * script. Components read it here instead of hard-coding 64px.
 */
import { computed, type ComputedRef } from 'vue';
import { useNuxtApp } from '#app';
import type { ThemePlugin } from '~/theme/_shared/types';

/** Rail width used when the active theme does not author one. */
export const DEFAULT_RAIL_WIDTH = 64;

export interface UseThemeLayoutReturn {
    /** Collapsed sidebar rail width in CSS pixels. */
    railWidth: ComputedRef<number>;
}

export function useThemeLayout(): UseThemeLayoutReturn {
    const theme = useNuxtApp().$theme as ThemePlugin | undefined;
    const railWidth = computed(() => {
        if (!theme) return DEFAULT_RAIL_WIDTH;
        // Re-evaluate once a lazily loaded theme finishes applying.
        void theme.resolversVersion.value;
        return theme.getTheme(theme.activeTheme.value)?.layout?.railWidth ?? DEFAULT_RAIL_WIDTH;
    });
    return { railWidth };
}
