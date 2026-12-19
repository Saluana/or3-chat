import { ref, shallowRef } from 'vue';
import {
    defineNuxtPlugin,
    onNuxtReady,
    useAppConfig,
    useColorMode,
    useRuntimeConfig,
} from '#imports';
import { createThemeRuntimeRegistry } from '~/theme/_shared/theme-runtime-registry';
import type { CompiledTheme, ThemePlugin } from '~/theme/_shared/types';
import {
    createThemeBehaviorHost,
    sourceThemeBehaviorModules,
} from '~/theme/_shared/theme-behavior';
import {
    applyThemeClasses,
    removeThemeClasses,
    deactivateThemeCSS,
    loadThemeCSS,
    unloadThemeCSS,
} from '~/theme/_shared/css-selector-runtime';
import { revokeBackgroundBlobs } from '~/core/theme/backgrounds';
import {
    loadThemeManifest,
    loadThemeStylesheets,
    deactivateThemeStylesheets,
    unloadThemeStylesheets,
    type ThemeManifestEntry,
} from '~/theme/_shared/theme-manifest';
import { iconRegistry, type IconRegistryState } from '~/theme/_shared/icon-registry';
import { getCachedSessionPayload } from '~/composables/auth/useSessionContext';
import { useThemeSelection } from '~/composables/useThemeSelection';
import { pickDefaultTheme } from '~/theme/_shared/default-theme';
import { FALLBACK_THEME_NAME } from '~/theme/_shared/constants';
import { readCookie, sanitizeThemeName } from '~/theme/_shared/theme-core';
import {
    cloneDeep,
    computeEffectiveAppConfig,
    replaceReactiveObject,
} from '~/theme/_shared/theme-core';
import { setActiveThemeSafe } from '~/theme/_shared/theme-loader';
import {
    CORE_APP_COMPONENT_DEFAULTS,
    createThemeComponentMap,
} from '~/theme/_shared/theme-components-registry';
import {
    shouldReleasePreviousThemeResources,
    ThemeActivationCoordinator,
} from '~/theme/_shared/activation-transaction';

export type { ThemePlugin } from '~/theme/_shared/types';

export default defineNuxtPlugin(async (nuxtApp) => {
    const colorMode = useColorMode();
    // Restore SSR icons before loading themes. Hydrating later would discard
    // maps registered by client theme loading and workspace-profile preloading.
    if (nuxtApp.payload.iconRegistry) {
        iconRegistry.hydrate(nuxtApp.payload.iconRegistry as IconRegistryState);
    }

    const THEME_CLASSES = [
        'light',
        'dark',
        'light-high-contrast',
        'dark-high-contrast',
        'light-medium-contrast',
        'dark-medium-contrast',
    ];

    const manifestResult = await loadThemeManifest();
    const manifestEntries = manifestResult.entries;
    const themeManifest = new Map<string, ThemeManifestEntry>();
    for (const entry of manifestEntries) {
        themeManifest.set(entry.name, entry);
    }

    const cleanupCallbacks: Array<() => void> = [];
    const registerCleanup = (fn: () => void) => {
        cleanupCallbacks.push(fn);
    };
    if (import.meta.hot) {
        import.meta.hot.dispose(() => {
            while (cleanupCallbacks.length > 0) {
                const cleanup = cleanupCallbacks.pop();
                try {
                    cleanup?.();
                } catch (error) {
                    console.error('[theme] cleanup failed', error);
                }
            }
        });
    }

    if (manifestEntries.length === 0 && import.meta.dev) {
        console.warn(
            `[theme] No theme definitions discovered. Falling back to "${FALLBACK_THEME_NAME}".`
        );
    }

    const appConfig = useAppConfig() as any;
    // Create a JSON snapshot of the original appConfig for restoration
    // This saves significant memory compared to deep cloning
    const baseAppConfig = cloneDeep(appConfig) as Record<string, unknown>;

    const initialPatch = (nuxtApp.payload as any)?.data
        ?.__or3ThemeAppConfigPatch;
    const appliedThemeConfigKeys = new Set<string>();
    if (initialPatch && typeof initialPatch === 'object') {
        for (const key of Object.keys(initialPatch)) {
            appliedThemeConfigKeys.add(key);
        }
        replaceReactiveObject(
            appConfig,
            computeEffectiveAppConfig(baseAppConfig, { appPatch: initialPatch })
        );
    }

    registerCleanup(() => {
        // Restore from snapshot only on cleanup
        replaceReactiveObject(appConfig, baseAppConfig);
    });
    const effectiveAppConfigCache = new Map<
        string,
        Record<string, unknown>
    >();

    const applyEffectiveAppConfig = (
        theme?: CompiledTheme | null,
        patch?: Record<string, unknown> | null
    ) => {
        const cacheKey = theme?.name ?? '__base__';
        let effective = effectiveAppConfigCache.get(cacheKey);
        if (!effective) {
            effective = computeEffectiveAppConfig(baseAppConfig, {
                appPatch: patch,
                uiPatch: theme?.ui,
            });
            effectiveAppConfigCache.set(cacheKey, effective);
        }

        const nextKeys = new Set(Object.keys(patch ?? {}));
        if (theme?.ui) nextKeys.add('ui');
        const keysToUpdate = new Set([
            ...appliedThemeConfigKeys,
            ...nextKeys,
        ]);

        for (const key of keysToUpdate) {
            if (!(key in effective)) {
                delete appConfig[key];
                continue;
            }
            const current = appConfig[key];
            const value = effective[key];
            if (
                current &&
                value &&
                typeof current === 'object' &&
                typeof value === 'object' &&
                !Array.isArray(current) &&
                !Array.isArray(value)
            ) {
                replaceReactiveObject(
                    current as Record<string, unknown>,
                    value as Record<string, unknown>
                );
            } else if (!Object.is(current, value)) {
                appConfig[key] = cloneDeep(value);
            }
        }

        appliedThemeConfigKeys.clear();
        for (const key of nextKeys) appliedThemeConfigKeys.add(key);
    };

    const runtimeConfig = useRuntimeConfig();
    // Determine current default theme from manifest
    const configuredDefaultTheme = runtimeConfig.public?.branding?.defaultTheme;
    const normalizedConfiguredDefault =
        typeof configuredDefaultTheme === 'string' && configuredDefaultTheme !== 'system'
            ? configuredDefaultTheme
            : null;
    const availableThemes = new Set(themeManifest.keys());
    const manifestDefaultTheme = manifestEntries.find((entry) => entry.isDefault)?.name ?? null;
    const defaultDecision = pickDefaultTheme({
        manifestNames: manifestEntries.map((entry) => entry.name),
        manifestDefaultName: manifestDefaultTheme,
        configuredDefaultName: normalizedConfiguredDefault,
        fallbackThemeName: FALLBACK_THEME_NAME,
    });

    // Build disabled themes set from runtime config
    const rawDisabledThemes = (runtimeConfig.public as Record<string, unknown>).branding as Record<string, unknown> | undefined;
    const disabledThemesArray = rawDisabledThemes?.disabledThemes;
    const disabledThemes = new Set(
        Array.isArray(disabledThemesArray) ? (disabledThemesArray as string[]).filter(Boolean) : []
    );

    const DEFAULT_THEME = defaultDecision.defaultTheme;

    if (
        import.meta.dev &&
        normalizedConfiguredDefault &&
        !availableThemes.has(normalizedConfiguredDefault.toLowerCase())
    ) {
        console.warn(
            `[theme] Default theme "${normalizedConfiguredDefault}" not found. Falling back to "${DEFAULT_THEME}".`
        );
    }
    if (import.meta.dev) {
        for (const warning of defaultDecision.warnings) {
            console.warn(warning);
        }
        if (manifestResult.errors.length > 0) {
            console.warn('[theme] Manifest contained load errors.', manifestResult.errors);
        }
    }

    // Previous default theme persistence keys
    const previousDefaultStorageKey = 'previousDefaultTheme';
    const previousDefaultCookieKey = 'or3_previous_default_theme';
    // Active theme persistence keys (declared early for migration logic)
    const activeThemeStorageKey = 'activeTheme';
    const activeThemeCookieKey = 'or3_active_theme';

    const readPreviousDefaultCookie = () => {
        return readCookie(document.cookie, previousDefaultCookieKey);
    };

    const writePreviousDefaultCookie = (themeName: string) => {
        document.cookie = `${previousDefaultCookieKey}=${encodeURIComponent(
            themeName
        )}; path=/; max-age=${60 * 60 * 24 * 365}; SameSite=Lax`;
    };

    const previousDefaultStored =
        localStorage.getItem(previousDefaultStorageKey) ||
        readPreviousDefaultCookie();

    // Auto-migrate if the default theme changed and user never explicitly chose a different theme
    // Conditions for migration:
    // 1. previousDefaultStored exists and is different from current DEFAULT_THEME
    // 2. activeTheme/localStorage choice equals previousDefaultStored OR is missing
    // 3. stored theme not explicitly set by user (heuristic: if activeTheme === previous default or no stored theme)
    // This prevents forcing a user off a theme they picked manually.

    const rawStoredActiveTheme = localStorage.getItem(activeThemeStorageKey);
    const shouldMigrateDefault =
        previousDefaultStored &&
        previousDefaultStored !== DEFAULT_THEME &&
        (!rawStoredActiveTheme ||
            rawStoredActiveTheme === previousDefaultStored);

    if (shouldMigrateDefault) {
        if (import.meta.dev) {
            console.info(
                `[theme] Default theme changed from "${previousDefaultStored}" to "${DEFAULT_THEME}". Auto-migrating user to new default.`
            );
        }
        // Clear any persisted active theme that matches old default so initialization uses new default
        if (rawStoredActiveTheme === previousDefaultStored) {
            localStorage.removeItem(activeThemeStorageKey);
        }
    }

    // Persist new default for future migration comparisons
    try {
        localStorage.setItem(previousDefaultStorageKey, DEFAULT_THEME);
        writePreviousDefaultCookie(DEFAULT_THEME);
    } catch (_) {
        // Ignore storage errors silently
    }

    const storageKey = 'theme';
    const root = document.documentElement;
    const selectionRepository = useThemeSelection();
    // Do not block hydration waiting for IndexedDB. SSR already rendered the
    // cookie/default theme; reconcile any differing KV preference after ready.
    const kvSelectionPromise = selectionRepository.ensureLoaded().catch(() => {});

    const getSystemPref = () =>
        window.matchMedia('(prefers-color-scheme: dark)').matches
            ? 'dark'
            : 'light';

    const apply = (name: string) => {
        for (const cls of THEME_CLASSES) {
            if (cls !== name && root.classList.contains(cls)) {
                root.classList.remove(cls);
            }
        }
        if (!root.classList.contains(name)) {
            root.classList.add(name);
        }
    };

    const read = () => {
        // Nuxt temporarily writes its SSR preference to storage while unknown.
        // Keep the pre-paint script's resolved class until hydration restores it.
        const scheme = colorMode.unknown
            ? THEME_CLASSES.find(name => root.classList.contains(name))
            : localStorage.getItem(storageKey);
        return scheme && THEME_CLASSES.includes(scheme) ? scheme : null;
    };
    const readActiveTheme = () =>
        localStorage.getItem(activeThemeStorageKey);
    const readActiveThemeCookie = () => {
        return readCookie(document.cookie, activeThemeCookieKey);
    };

    const writeActiveThemeCookie = (themeName: string) => {
        document.cookie = `${activeThemeCookieKey}=${encodeURIComponent(
            themeName
        )}; path=/; max-age=${60 * 60 * 24 * 365}; SameSite=Lax`;
    };

    const current = ref(read() || getSystemPref());
    apply(current.value);

    const set = (name: string) => {
        current.value = name;
        localStorage.setItem(storageKey, name);
        colorMode.preference = name;
        apply(name);
    };

    const toggle = () =>
        set(current.value.startsWith('dark') ? 'light' : 'dark');

    const media = window.matchMedia('(prefers-color-scheme: dark)');
    const onChange = (e: MediaQueryListEvent) => {
        if (!read()) {
            current.value = e.matches ? 'dark' : 'light';
            apply(current.value);
        }
    };
    media.addEventListener('change', onChange);
    registerCleanup(() => media.removeEventListener('change', onChange));

    nuxtApp.hook('app:beforeMount', () => {
        current.value = read() || getSystemPref();
        apply(current.value);
    });

    // ===== REFINED THEME SYSTEM INTEGRATION =====
    // Load compiled theme configs and initialize resolvers

    // Registry of compiled themes and their resolvers
    const registry = createThemeRuntimeRegistry(themeManifest, DEFAULT_THEME, iconRegistry);
    const {
        themes: themeRegistry, appConfigOverrides: themeAppConfigOverrides,
        loadTheme, ensureThemeLoaded, getResolver,
    } = registry;
    registerCleanup(() => {
        if (typeof document === 'undefined') return;
        themeRegistry.forEach((theme, name) => {
            if (theme.cssSelectors) {
                removeThemeClasses(name);
            }
            if (theme.hasStyleSelectors) {
                unloadThemeCSS(name);
            }
        });
        themeManifest.forEach((entry) => {
            unloadThemeStylesheets(entry.name);
        });
        document
            .querySelectorAll('[data-theme-style]')
            .forEach((el) => el.remove());
        document.documentElement.removeAttribute('data-theme');
        for (const cls of THEME_CLASSES) {
            root.classList.remove(cls);
        }
        revokeBackgroundBlobs();
    });
    registerCleanup(() => {
        registry.clearCompiledThemes();
        effectiveAppConfigCache.clear();
        appliedThemeConfigKeys.clear();
        resolversVersion.value = 0;
    });

    const sanitizeTheme = (themeName: string | null) =>
        sanitizeThemeName(themeName, availableThemes);

    // Hydrate with the exact theme emitted by SSR. Persisted client state can
    // differ on a first request (for example, legacy localStorage exists but
    // its cookie has not been sent yet). Activating that preference here would
    // change component implementations and app config underneath hydration.
    const renderedTheme =
        sanitizeTheme(document.documentElement.getAttribute('data-theme')) ??
        DEFAULT_THEME;
    const activeTheme = ref<string>(renderedTheme);
    const activeComponents = shallowRef({
        ...CORE_APP_COMPONENT_DEFAULTS,
    });
    const resolversVersion = ref(0);
    const bumpResolversVersion = () => {
        resolversVersion.value += 1;
    };
    const activationCoordinator = new ThemeActivationCoordinator();
    const behaviorHost = createThemeBehaviorHost(sourceThemeBehaviorModules, {
        warn: (message, error) => {
            if (import.meta.dev) console.warn(message, error ?? '');
        },
    });
    registerCleanup(() => behaviorHost.deactivate());
    let appliedThemeName: string | null = null;
    const syncActiveComponents = () => {
        const theme = themeRegistry.get(activeTheme.value);
        const manifest = themeManifest.get(activeTheme.value);

        const next =
            theme && manifest
                ? createThemeComponentMap(
                      manifest.dirName,
                      theme.customComponents
                  )
                : { ...CORE_APP_COMPONENT_DEFAULTS };
        const currentMap = activeComponents.value;
        const keys = Object.keys(next) as Array<keyof typeof next>;
        const unchanged =
            keys.length === Object.keys(currentMap).length &&
            keys.every((k) => currentMap[k] === next[k]);
        if (!unchanged) {
            activeComponents.value = next;
        }
    };

    /**
     * Set active theme (for refined theme system)
     *
     * This switches the active theme and persists the selection.
     */
    let templateWorkspace: string | null = null;
    const setActiveTheme = async (themeName: string, isValid?: () => boolean, persist = true, commitWorkspace?: () => void) => {
        if (isValid && !isValid()) return;
        const transaction = activationCoordinator.begin();
        const canCommit = () => transaction.isCurrent() && (isValid?.() ?? true);
        const previousThemeName = activeTheme.value;
        let target = sanitizeTheme(themeName) ?? DEFAULT_THEME;

        if (!themeManifest.has(target) && manifestEntries[0]) {
            target = manifestEntries[0].name;
        }

        if (!themeManifest.has(target)) {
            if (import.meta.dev) {
                console.warn('[theme] No available themes to activate.');
            }
            return;
        }

        // Block switching to a disabled theme (unless it's the default — admin wouldn't disable the default)
        if (disabledThemes.has(target) && target !== DEFAULT_THEME) {
            if (import.meta.dev) {
                console.warn(`[theme] Theme "${target}" is disabled. Falling back to "${DEFAULT_THEME}".`);
            }
            target = DEFAULT_THEME;
        }

        if (target === activeTheme.value && appliedThemeName === target) {
            if (canCommit()) commitWorkspace?.();
            return;
        }

        const activation = await setActiveThemeSafe(target, {
            availableThemes,
            defaultTheme: DEFAULT_THEME,
            previousTheme: activeTheme.value,
            ensureLoaded: ensureThemeLoaded,
        });

        if (!canCommit()) return;

        if (!activation.ok) {
            if (import.meta.dev) {
                console.warn(
                    `[theme] Failed to activate theme "${target}" (reason: ${activation.reason}).`
                );
            }
            return;
        }

        target = activation.activeTheme;

        const theme = themeRegistry.get(target);
        const manifest = themeManifest.get(target);
        if (theme && manifest) {
            try {
                await Promise.all([
                    loadThemeStylesheets(manifest),
                    theme.hasStyleSelectors
                        ? loadThemeCSS(target, runtimeConfig.app.buildId)
                        : Promise.resolve(),
                ]);
            } catch (error) {
                // Keep the previous theme active: a missing required stylesheet
                // must not commit a half-styled activation. The failed link was
                // removed by the loader so a later retry issues a fresh request.
                if (import.meta.dev) {
                    console.warn(
                        `[theme] Keeping "${previousThemeName}" active; required resources for "${target}" failed to load.`,
                        error
                    );
                }
                return;
            }
        }
        if (!canCommit()) return;

        // A hydration re-apply may target the already-active theme. In that
        // case the links above are the active resources, not stale resources.
        if (
            shouldReleasePreviousThemeResources(previousThemeName, target)
        ) {
            const previousTheme = themeRegistry.get(previousThemeName);
            if (previousTheme?.cssSelectors) {
                removeThemeClasses(previousTheme.name);
            }

            if (previousTheme?.hasStyleSelectors) {
                deactivateThemeCSS(previousTheme.name);
            }

            const previousManifest = themeManifest.get(previousThemeName);
            if (previousManifest) {
                deactivateThemeStylesheets(previousManifest.name);
            }
        }

        commitWorkspace?.();
        activeTheme.value = target;
        if (persist) {
            if (templateWorkspace) {
                // The displayed registered theme can outlive its private
                // storage owner while a workspace replacement is staging.
                const owner = getCachedSessionPayload();
                if (owner?.appAccessAllowed && owner.session?.workspace?.id === templateWorkspace) {
                    localStorage.setItem(activeThemeStorageKey + ':' + templateWorkspace, target);
                }
            } else {
                localStorage.setItem(activeThemeStorageKey, target);
                void selectionRepository.setSelectedTheme(target);
                writeActiveThemeCookie(target);
            }
        }
        iconRegistry.setActiveTheme(target);

        // Loaded compiled themes remain cached; visual resources are managed separately.
        const themePatch = themeAppConfigOverrides.get(target) ?? null;
        applyEffectiveAppConfig(theme ?? null, themePatch);

        if (theme && manifest) {
            if (!theme.hasStyleSelectors) {
                unloadThemeCSS(target);
            }

            // Set data-theme attribute only when changed to avoid redundant style invalidation
            if (document.documentElement.getAttribute('data-theme') !== target) {
                document.documentElement.setAttribute('data-theme', target);
            }

            // Apply runtime classes (Tailwind utilities)
            if (theme.cssSelectors) {
                applyThemeClasses(target, theme.cssSelectors);
            }

            // Inject CSS variables if present
            if (theme.cssVariables) {
                injectThemeVariables(target, theme.cssVariables);
            }

        }

        if (!transaction.isCurrent()) return;

        syncActiveComponents();

        bumpResolversVersion();
        appliedThemeName = target;

        // Trusted source-theme behavior starts once the theme is visible; the
        // previous theme's behavior is cleaned up first.
        void behaviorHost.activate(target, manifest?.dirName ?? target, theme?.behavior);
    };

    const resolvePreferredTheme = () => {
        const raw =
            selectionRepository.selectedTheme.value ||
            readActiveThemeCookie() ||
            readActiveTheme();
        const sanitized = sanitizeTheme(raw);
        if (shouldMigrateDefault) return DEFAULT_THEME;
        if (raw && !sanitized && import.meta.dev) {
            console.warn(
                `[theme] Ignoring stored theme "${raw}" because it is not registered. ` +
                    `Registered themes: ${manifestEntries.map((entry) => entry.name).join(', ')}. ` +
                    'A newly added theme folder is registered once it compiles (`bun run theme:validate`).'
            );
        }
        return sanitized || DEFAULT_THEME;
    };

    const themeApi: ThemePlugin = {
        // Original theme API (for light/dark mode)
        set,
        toggle,
        get: () => current.value,
        system: getSystemPref,
        current, // expose ref for reactivity if needed

        // Refined theme system API (for theme variants)
        activeTheme, // Reactive ref to active theme name
        resolversVersion, // Bumps whenever a theme finishes applying
        async setTemplateWorkspace(workspace, base, isValid, commitPalette?: () => void) {
            if (!isValid()) return;
            if (!workspace && !templateWorkspace) {
                commitPalette?.();
                return;
            }
            const key = workspace ? activeThemeStorageKey + ':' + workspace : activeThemeStorageKey;
            const preferred = workspace ? localStorage.getItem(key) || base || DEFAULT_THEME : resolvePreferredTheme();
            // Updating a template is not a user choice. Publish its storage
            // owner and palette only inside the winning activation transaction.
            await setActiveTheme(preferred, isValid, false, () => {
                templateWorkspace = workspace;
                commitPalette?.();
            });
        },
        setActiveTheme, // Function to switch themes
        getResolver, // Function to get resolver for a theme
        loadTheme, // Function to dynamically load a theme
        getTheme: (themeName: string) => themeRegistry.get(themeName) || null, // Get cached theme
        activeComponents,
        availableThemes: manifestEntries.map((entry) => ({
            name: entry.name,
            displayName: entry.displayName,
            description: entry.description,
        })),
    };

    nuxtApp.provide('theme', themeApi);

    // Apply only the server-rendered theme before hydration (loading only that
    // theme's chunk, not an extra copy of DEFAULT_THEME). Once Nuxt has mounted,
    // reconcile against KV/localStorage without blocking initial hydration.
    try {
        await setActiveTheme(renderedTheme, undefined, false);
        onNuxtReady(async () => {
            await kvSelectionPromise;
            if (appliedThemeName !== renderedTheme || templateWorkspace) return;
            const preferredTheme = resolvePreferredTheme();
            if (preferredTheme !== activeTheme.value) {
                await themeApi.setActiveTheme(preferredTheme);
            }
        });
    } catch (e) {
        if (import.meta.dev) {
            console.warn(
                '[theme] Failed to auto-apply active theme on init',
                e
            );
        }
    }

});

// Maintain one <style> element per theme for CSS vars
const THEME_STYLE_ID_PREFIX = 'or3-theme-vars-';
function injectThemeVariables(themeName: string, css: string) {
    if (typeof document === 'undefined' || !document.head) {
        return;
    }
    const safeThemeName = themeName.replace(/[^a-z0-9-]/gi, '-').toLowerCase();
    const id = THEME_STYLE_ID_PREFIX + safeThemeName;
    let style = document.getElementById(id) as HTMLStyleElement | null;
    if (!style) {
        style = document.createElement('style');
        style.id = THEME_STYLE_ID_PREFIX + safeThemeName;
        style.setAttribute('data-theme-style', safeThemeName);
        document.head.appendChild(style);
    }
    const nextCss = css.replace(/<\/style>/gi, '<\\/style>');
    if (style.textContent !== nextCss) {
        style.textContent = nextCss;
    }
}
