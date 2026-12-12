import { addCollection, type IconifyJSON } from '@iconify/vue';
import { themeIconBundleLoaders } from '#build/or3/theme-icons';
import type { IconRegistry } from './icon-registry';
import { lucideAliases } from './lucide-aliases';
import { prepareThemeEntry } from './prepare-theme';
import { RuntimeResolver } from './runtime-resolver';
import { ensureThemeLoaded, type ThemeLoadState } from './theme-loader';
import type { ThemeManifestEntry } from './theme-manifest';
import type { CompiledTheme } from './types';

const registeredClientIconThemes = new Set<string>();

async function ensureThemeClientIconsLoaded(dirName: string): Promise<void> {
    if (!import.meta.client || registeredClientIconThemes.has(dirName)) return;
    const loader = (themeIconBundleLoaders as Record<string, (() => Promise<{ default?: IconifyJSON[] }>) | undefined>)[dirName];
    if (!loader) {
        registeredClientIconThemes.add(dirName);
        return;
    }
    try {
        const mod = await loader();
        const collections = mod.default;
        if (Array.isArray(collections)) {
            for (const col of collections) addCollection(col);
        }
        registeredClientIconThemes.add(dirName);
    } catch {
        // Icon API / fallback collection handles missing glyphs if dynamic load fails.
    }
}

/** Owned by one Nuxt app on the client or one render on the server. */
export function createThemeRuntimeRegistry(
    manifestByName: Map<string, ThemeManifestEntry>,
    defaultTheme: string,
    icons: IconRegistry,
    onPrepared?: (entry: ThemeManifestEntry) => void,
) {
    const themes = new Map<string, CompiledTheme>();
    const resolvers = new Map<string, RuntimeResolver>();
    const appConfigOverrides = new Map<string, Record<string, unknown> | null>();
    const state: ThemeLoadState = { loadedThemes: new Set(), loadingThemes: new Map() };

    function resolverFor(name: string) {
        const cached = resolvers.get(name);
        if (cached) return cached;
        const theme = themes.get(name);
        if (!theme) return null;
        const resolver = new RuntimeResolver(theme);
        resolvers.set(name, resolver);
        return resolver;
    }

    async function registerTheme(entry: ThemeManifestEntry) {
        const name = entry.name;
        if (themes.has(name)) {
            resolverFor(name);
            return;
        }
        const [{ compiledTheme, appConfig }] = await Promise.all([
            prepareThemeEntry(entry),
            ensureThemeClientIconsLoaded(entry.dirName),
        ]);
        onPrepared?.(entry);
        themes.set(name, compiledTheme);
        if (compiledTheme.icons) icons.registerTheme(name, compiledTheme.icons);
        // A theme's own app.config aliases win over the Lucide table.
        const icon = appConfig?.icon as { aliases?: Record<string, string> } | undefined;
        appConfigOverrides.set(name, {
            ...appConfig,
            icon: { ...icon, aliases: { ...lucideAliases(icons, name), ...icon?.aliases } },
        });
        resolvers.set(name, new RuntimeResolver(compiledTheme));
    }

    const load = (name: string) => ensureThemeLoaded(name, { manifestByName, state, registerTheme });
    return {
        themes,
        appConfigOverrides,
        async loadTheme(name: string) {
            return await load(name) ? themes.get(name) ?? null : null;
        },
        async ensureThemeLoaded(name: string) {
            const loaded = await load(name);
            if (loaded) resolverFor(name);
            return loaded;
        },
        getResolver(name: string) {
            const resolver = resolverFor(name);
            if (resolver) return resolver;
            const fallback = name !== defaultTheme ? resolvers.get(defaultTheme) : null;
            if (import.meta.dev) {
                console.warn(fallback
                    ? `[theme] No resolver found for theme "${name}". Falling back to "${defaultTheme}".`
                    : `[theme] No resolver found for theme "${name}". Theme may not be compiled.`);
            }
            return fallback ?? null;
        },
        clearCompiledThemes() {
            themes.clear();
            resolvers.clear();
            appConfigOverrides.clear();
        },
        removeTheme(name: string) {
            themes.delete(name);
            resolvers.delete(name);
            appConfigOverrides.delete(name);
            icons.unregisterTheme(name);
            state.loadedThemes.delete(name);
            state.loadingThemes.delete(name);
        },
    };
}
