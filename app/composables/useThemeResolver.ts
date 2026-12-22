/**
 * Theme Resolver Composable
 *
 * Provides programmatic access to the theme resolver for advanced use cases.
 * Most components should use the v-theme directive instead, but this composable
 * is useful when you need direct control over override resolution.
 *
 * @example
 * ```vue
 * <script setup>
 * const { resolveOverrides } = useThemeResolver();
 *
 * const buttonProps = computed(() =>
 *   resolveOverrides({
 *     component: 'button',
 *     context: 'chat',
 *     identifier: 'chat.send',
 *   })
 * );
 * </script>
 *
 * <template>
 *   <UButton v-bind="buttonProps">Send</UButton>
 * </template>
 * ```
 */

import { computed, getCurrentInstance, unref } from 'vue';
import { useNuxtApp } from '#app';
import type { ComputedRef, ComponentPublicInstance } from 'vue';
import { sameConfigValue } from '../theme/_shared/theme-core';
import { EMPTY_PROPS, type ResolveParams } from '../theme/_shared/runtime-resolver';
import type { ResolvedOverrideProps } from '../theme/_shared/types';

/** Resolved theme override props - can contain any component props */
export type OverrideProps = ResolvedOverrideProps;

// Replaced resolvers and unmounted components can both be collected.
const componentOverrideCache = new WeakMap<
    ComponentPublicInstance,
    WeakMap<object, Map<string, OverrideProps>>
>();

const MAX_CACHE_ENTRIES = 50;

/**
 * Internal helper to build deterministic cache keys for override resolution.
 * Returns null when caching should be skipped (e.g. element-specific matches).
 */
function createThemeOverrideCacheKey(
    params: ResolveParams | null | undefined
): string | null {
    if (!params) return null;
    const { component, context, identifier, state, isNuxtUI, element } = params;

    // Element-scoped matches depend on live DOM, skip caching to avoid stale data.
    if (!component || element) {
        return null;
    }

    return [
        component,
        context ?? '',
        identifier ?? '',
        state ?? '',
        isNuxtUI ? 'ui' : 'plain',
    ].join('|');
}

export interface UseThemeResolverReturn {
    /**
     * Resolve theme overrides for given parameters
     *
     * @param params - Resolution parameters
     * @returns Resolved override props
     */
    resolveOverrides: (params: ResolveParams) => OverrideProps;

    /**
     * Current active theme name
     */
    activeTheme: ComputedRef<string>;

    /**
     * Switch to a different theme
     *
     * @param themeName - Theme to switch to
     */
    setActiveTheme: (themeName: string) => Promise<void>;
}

/**
 * Use theme resolver composable
 *
 * Provides access to theme resolution functionality for programmatic use.
 * Automatically tracks the active theme and re-resolves when it changes.
 *
 * @returns Theme resolver utilities
 */
export function useThemeResolver(): UseThemeResolverReturn {
    const nuxtApp = useNuxtApp();
    const theme = nuxtApp.$theme;

    const activeTheme = computed(() => theme.activeTheme.value);

    const resolveOverrides = (params: ResolveParams): OverrideProps => {
        void theme.resolversVersion?.value;
        const currentTheme = theme.activeTheme.value;
        const resolver = theme.getResolver(currentTheme);

        if (!resolver) {
            if (import.meta.dev) {
                console.warn(
                    `[useThemeResolver] No resolver found for theme "${currentTheme}"`
                );
            }
            return EMPTY_PROPS;
        }

        const resolved = resolver.resolve(params);
        return resolved.props;
    };

    const setActiveTheme = async (themeName: string): Promise<void> => {
        await theme.setActiveTheme(themeName);
    };

    return {
        resolveOverrides,
        activeTheme,
        setActiveTheme,
    };
}

/**
 * Reactive theme overrides composable
 *
 * Returns a reactive computed ref that automatically updates when the theme changes.
 * This is useful for components that need to react to theme switches.
 *
 * @param params - Resolution parameters (can be a ref or computed)
 * @returns Reactive computed ref with resolved overrides
 *
 * @example
 * ```vue
 * <script setup>
 * const props = defineProps<{ identifier?: string }>();
 *
 * const overrides = useThemeOverrides({
 *   component: 'button',
 *   context: 'chat',
 *   identifier: props.identifier,
 * });
 * </script>
 *
 * <template>
 *   <UButton v-bind="overrides">Click me</UButton>
 * </template>
 * ```
 */
export function useThemeOverrides(
    params: ResolveParams | ComputedRef<ResolveParams>
): ComputedRef<OverrideProps> {
    const theme = useNuxtApp().$theme;
    const proxy = getCurrentInstance()?.proxy;

    return computed<OverrideProps>((previous) => {
        void theme.resolversVersion?.value;
        const resolver = theme.getResolver(theme.activeTheme.value);
        if (!resolver) return EMPTY_PROPS;
        const input = unref(params);
        const key = createThemeOverrideCacheKey(input);
        let cache: Map<string, OverrideProps> | undefined;
        if (proxy && key) {
            let byResolver = componentOverrideCache.get(proxy);
            if (!byResolver) {
                byResolver = new WeakMap();
                componentOverrideCache.set(proxy, byResolver);
            }
            cache = byResolver.get(resolver);
            if (!cache) {
                cache = new Map();
                byResolver.set(resolver, cache);
            }
        }

        const cached = key && cache?.get(key);
        const props = cached || resolver.resolve(input).props;
        const stable = previous && sameConfigValue(previous, props) ? previous : props;
        if (cache && key && !cached) {
            if (cache.size >= MAX_CACHE_ENTRIES) cache.delete(cache.keys().next().value!);
            cache.set(key, stable);
        }
        return stable;
    });
}
