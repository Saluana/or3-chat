import { computed, toValue, type ComputedRef, type MaybeRefOrGetter } from 'vue';
import { useNuxtApp } from '#app';
import type { IconRegistry } from '~/theme/_shared/icon-registry';
import type { IconToken } from '~/config/icon-tokens';

// Each SSR request provides its own registry. Only static tokens share a computed.
const icons = new WeakMap<IconRegistry, Map<IconToken, ComputedRef<string>>>();

/**
 * Reactive composable to resolve icon tokens based on the current theme.
 *
 * @param token - The semantic icon token, ref, or getter to resolve
 * @returns A computed string containing the concrete icon name (e.g., 'pixelarticons:home')
 *
 * @example
 * ```vue
 * <script setup>
 * const icon = useIcon('shell.sidebar.toggle.left');
 * </script>
 * <template>
 *   <UButton :icon="icon" />
 * </template>
 * ```
 */
export const useIcon = (token: MaybeRefOrGetter<IconToken>) => {
    const registry = useNuxtApp().$iconRegistry as IconRegistry;
    if (typeof token !== 'string') {
        return computed(() => registry.resolve(toValue(token)));
    }
    let cache = icons.get(registry);
    if (!cache) {
        cache = new Map();
        icons.set(registry, cache);
    }
    let icon = cache.get(token);
    if (!icon) {
        icon = computed(() => registry.resolve(token));
        cache.set(token, icon);
    }
    return icon;
};
