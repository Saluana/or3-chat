import { ref, shallowRef, type Ref } from 'vue';
import { appendResponseHeader } from 'h3';
import type { NuxtApp } from '#app';
import { defineNuxtPlugin, useAppConfig, useHead, useRuntimeConfig } from '#imports';
import { createThemeRuntimeRegistry } from '~/theme/_shared/theme-runtime-registry';
import type { CompiledTheme, ThemePlugin, ThemeSwitchResult } from '~/theme/_shared/types';
import { IconRegistry } from '~/theme/_shared/icon-registry';
import {
    buildThemeHead,
    type ResolvedThemeStylesheet,
} from '~/theme/_shared/theme-head';
import {
    loadThemeManifest,
    resolveThemeStylesheetHref,
    type ThemeManifestEntry,
} from '~/theme/_shared/theme-manifest';
import { pickDefaultTheme } from '~/theme/_shared/default-theme';
import { FALLBACK_THEME_NAME } from '~/theme/_shared/constants';
import {
    cloneDeep,
    computeEffectiveAppConfig,
    replaceReactiveObject,
    sanitizeThemeName,
    readCookie,
} from '~/theme/_shared/theme-core';
import { setActiveThemeSafe } from '~/theme/_shared/theme-loader';
import {
    CORE_APP_COMPONENT_DEFAULTS,
    createThemeComponentMap,
} from '~/theme/_shared/theme-components-registry';
// The globally bundled faces from assets/css/fonts.css. Vite resolves these to
// the same hashed files the @font-face rules load, and fails the build if a
// file is missing, so a preload can never point at a nonexistent font.
import ibmPlexSansFont from '~/assets/fonts/ibm-plex-sans-latin.woff2?url';
import pressStartFont from '~/assets/fonts/press-start-2p-latin.woff2?url';
import vt323Font from '~/assets/fonts/vt323-latin.woff2?url';

const BUNDLED_FONT_FILES: Readonly<Record<string, string>> = {
    'ibm plex sans': ibmPlexSansFont,
    'press start 2p': pressStartFont,
    vt323: vt323Font,
};

/**
 * The bundled file for the theme's body face (the first family of its
 * `--font-sans`), or undefined when that face is a system font or ships with
 * the theme's own stylesheet. Preloading it lets the first paint use the
 * theme's text face instead of swapping from a fallback.
 */
function primaryBundledFontHref(cssVariables: string | undefined): string | undefined {
    const stack = cssVariables?.match(/--font-sans:\s*([^;]+);/)?.[1];
    const family = stack?.split(',')[0]?.trim().replace(/^["']|["']$/g, '').toLowerCase();
    return family ? BUNDLED_FONT_FILES[family] : undefined;
}

type NuxtUseHeadInput = Parameters<typeof useHead>[0];
type NuxtReactiveHead = Exclude<
    Extract<NuxtUseHeadInput, { readonly value: unknown }>['value'],
    false | null | undefined
>;

export default defineNuxtPlugin(async (nuxtApp) => {
    const ACTIVE_THEME_COOKIE = 'or3_active_theme';
    const iconRegistry = new IconRegistry();

    // Register one request-scoped head entry while the plugin's Vue/Nuxt
    // injection context is synchronously available. Async theme activation only
    // updates this ref; it must never invoke useHead itself.
    const themeHead = shallowRef<NuxtReactiveHead | null>(null);
    useHead(themeHead);

    const manifestResult = await loadThemeManifest();
    const manifestEntries = manifestResult.entries;
    const themeManifest = new Map<string, ThemeManifestEntry>();
    for (const entry of manifestEntries) {
        themeManifest.set(entry.name, entry);
    }
    const runtimeConfig = useRuntimeConfig();
    const activeComponents = shallowRef({
        ...CORE_APP_COMPONENT_DEFAULTS,
    });

    const appConfig = useAppConfig() as any;
    const baseAppConfig = cloneDeep(appConfig);

    const recordInitialAppConfigPatch = (
        patch?: Record<string, any> | null
    ) => {
        if (!patch) return;
        const payload = (nuxtApp.payload ||= { data: {} } as any);
        payload.data = payload.data || {};
        // The client derives its icon aliases from the icon registry payload.
        const { icon: _icon, ...payloadPatch } = patch;
        if (!Object.keys(payloadPatch).length) return;
        payload.data.__or3ThemeAppConfigPatch = cloneDeep(payloadPatch);
    };

    const applyEffectiveAppConfig = (
        theme?: CompiledTheme | null,
        patch?: Record<string, unknown> | null
    ) => {
        replaceReactiveObject(
            appConfig,
            computeEffectiveAppConfig(baseAppConfig, {
                appPatch: patch,
                uiPatch: theme?.ui,
            })
        );
    };

    if (manifestEntries.length === 0 && import.meta.dev) {
        console.warn(
            `[theme] No theme definitions discovered. Falling back to "${FALLBACK_THEME_NAME}".`
        );
    }

    // Read previous default from cookie to detect default changes across deploys
    const PREVIOUS_DEFAULT_COOKIE = 'or3_previous_default_theme';
    const previousDefault = readCookie(
        nuxtApp.ssrContext?.event.node.req.headers.cookie,
        PREVIOUS_DEFAULT_COOKIE
    );

    const availableThemes = new Set(themeManifest.keys());
    const configuredDefaultTheme =
        runtimeConfig.public?.branding?.defaultTheme;
    const normalizedConfiguredDefault =
        typeof configuredDefaultTheme === 'string' &&
        configuredDefaultTheme !== 'system'
            ? configuredDefaultTheme
            : null;
    const defaultDecision = pickDefaultTheme({
        manifestNames: manifestEntries.map((entry) => entry.name),
        manifestDefaultName:
            manifestEntries.find((entry) => entry.isDefault)?.name ?? null,
        configuredDefaultName: normalizedConfiguredDefault,
        fallbackThemeName: FALLBACK_THEME_NAME,
    });
    const DEFAULT_THEME = defaultDecision.defaultTheme;
    const branding = (runtimeConfig.public as Record<string, unknown>).branding as
        | Record<string, unknown>
        | undefined;
    const disabledThemes = new Set(
        Array.isArray(branding?.disabledThemes)
            ? (branding.disabledThemes as string[]).filter(Boolean)
            : []
    );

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

    // SSR-safe light/dark tracking (defaults to light)
    const current = ref<'light' | 'dark'>(
        detectServerScheme(nuxtApp.ssrContext)
    );

    const set = (name: string) => {
        current.value = (name.startsWith('dark') ? 'dark' : 'light');
    };

    const toggle = () => {
        set(current.value === 'dark' ? 'light' : 'dark');
    };

    const registry = createThemeRuntimeRegistry(themeManifest, DEFAULT_THEME, iconRegistry, (entry) => {
        // Preload the same module the client will reapply before hydration.
        if (nuxtApp.ssrContext) {
            (nuxtApp.ssrContext.modules ??= new Set()).add(`or3:theme:${entry.dirName}`);
        }
    });
    const {
        themes: themeRegistry, appConfigOverrides: themeAppConfigOverrides,
        loadTheme, ensureThemeLoaded, getResolver,
    } = registry;

    // Use imported sanitizeThemeName with availableThemes
    const sanitize = (name: string | null) => sanitizeThemeName(name, availableThemes);

    const cleanupInactiveThemes = (activeThemeName: string) => {
        for (const name of themeRegistry.keys()) {
            if (name !== activeThemeName && name !== DEFAULT_THEME) registry.removeTheme(name);
        }
    };

    const activeTheme = ref<string>(DEFAULT_THEME);
    const resolversVersion = ref(0);
    const bumpResolversVersion = () => {
        resolversVersion.value += 1;
    };
    const syncActiveComponents = () => {
        const compiledTheme = themeRegistry.get(activeTheme.value);
        const manifestEntry = themeManifest.get(activeTheme.value);

        activeComponents.value =
            compiledTheme && manifestEntry
                ? createThemeComponentMap(
                      manifestEntry.dirName,
                      compiledTheme.customComponents
                  )
                : { ...CORE_APP_COMPONENT_DEFAULTS };
    };

    const requestedTheme = readCookie(
        nuxtApp.ssrContext?.event.node.req.headers.cookie,
        ACTIVE_THEME_COOKIE
    );
    const cookieTheme = sanitize(requestedTheme);
    if (import.meta.dev && requestedTheme && !cookieTheme) {
        // Usually a theme folder added while the dev server was running
        // before it was compiled, or a typo in a theme name.
        console.warn(
            `[theme] Requested theme "${requestedTheme}" is not registered; rendering "${DEFAULT_THEME}". ` +
                `Registered themes: ${[...availableThemes].join(', ') || '(none)'}. ` +
                'Run `bun run theme:validate` or restart the dev server after adding a theme.'
        );
    }

    // If previous default changed and the cookie theme equals the previous default,
    // prefer the new DEFAULT_THEME (treat as a default migration rather than an explicit user choice).
    const shouldMigrateDefault =
        previousDefault &&
        previousDefault !== DEFAULT_THEME &&
        cookieTheme === previousDefault;

    if (shouldMigrateDefault) nuxtApp.payload.data.__or3ThemeMigratedFrom = previousDefault;
    const initialTheme = !shouldMigrateDefault && cookieTheme && !disabledThemes.has(cookieTheme)
        ? cookieTheme : DEFAULT_THEME;
    if (initialTheme !== DEFAULT_THEME) {
        try {
            const available = await ensureThemeLoaded(initialTheme);
            if (available) {
                activeTheme.value = initialTheme;
            } else {
                if (import.meta.dev) {
                    console.warn(
                        `[theme] Cookie theme "${initialTheme}" unavailable on SSR. Using "${DEFAULT_THEME}".`
                    );
                }
                await ensureThemeLoaded(DEFAULT_THEME);
            }
        } catch (error) {
            if (import.meta.dev) {
                console.warn(
                    `[theme] Failed to initialize cookie theme "${initialTheme}" on SSR. Using "${DEFAULT_THEME}".`,
                    error
                );
            }
            try {
                await ensureThemeLoaded(DEFAULT_THEME);
            } catch {}
        }
    } else {
        try {
            await ensureThemeLoaded(DEFAULT_THEME);
        } catch (error) {
            if (import.meta.dev) {
                console.warn('[theme] Failed to load default theme on SSR.', error);
            }
        }
    }

    // Persist current default into the response cookies for future comparisons,
    // only when it changed: an unchanged cookie needs no Set-Cookie on every page.
    // Append: replacing Set-Cookie would drop cookies that server middleware
    // already set on this page response (for example an invite link's token).
    try {
        const event = nuxtApp.ssrContext?.event;
        if (event && shouldMigrateDefault) appendResponseHeader(
            event, 'set-cookie',
            `${ACTIVE_THEME_COOKIE}=${encodeURIComponent(DEFAULT_THEME)}; Path=/; Max-Age=${60 * 60 * 24 * 365}; SameSite=Lax`
        );
        if (event && previousDefault !== DEFAULT_THEME) appendResponseHeader(
            event,
            'set-cookie',
            `${PREVIOUS_DEFAULT_COOKIE}=${encodeURIComponent(
                DEFAULT_THEME
            )}; Path=/; Max-Age=${60 * 60 * 24 * 365}; SameSite=Lax`
        );
    } catch {}

    const setActiveTheme = async (themeName: string): Promise<ThemeSwitchResult> => {
        let target = sanitize(themeName) ?? DEFAULT_THEME;

        if (disabledThemes.has(target) && target !== DEFAULT_THEME) {
            target = DEFAULT_THEME;
        }
        if (!themeManifest.has(target) && manifestEntries[0]) {
            target = manifestEntries[0].name;
        }

        if (!themeManifest.has(target)) {
            if (import.meta.dev) {
                console.warn(
                    '[theme] No available themes to activate during SSR.'
                );
            }
            return { ok: false, status: 'failed', activeTheme: activeTheme.value, reason: 'unavailable' };
        }

        const activation = await setActiveThemeSafe(target, {
            availableThemes,
            defaultTheme: DEFAULT_THEME,
            previousTheme: activeTheme.value,
            ensureLoaded: ensureThemeLoaded,
        });

        if (!activation.ok) {
            if (import.meta.dev) {
                console.warn(
                    `[theme] Failed to activate theme "${target}" during SSR (reason: ${activation.reason}).`
                );
            }
            return { ...activation, status: 'failed' };
        }

        target = activation.activeTheme;

        activeTheme.value = target;
        iconRegistry.setActiveTheme(target);
        cleanupInactiveThemes(target);
        const patch = themeAppConfigOverrides.get(target) ?? null;
        const compiledTheme = themeRegistry.get(target);
        applyEffectiveAppConfig(compiledTheme ?? null, patch);
        recordInitialAppConfigPatch(patch);
        syncActiveComponents();

        // Resolve the complete SSR head contribution, then patch the single head
        // entry registered synchronously at plugin startup.
        if (compiledTheme) {
            const resolvedStylesheets: ResolvedThemeStylesheet[] = [];
            if (
                compiledTheme.stylesheets &&
                compiledTheme.stylesheets.length > 0
            ) {
                const manifestEntry = themeManifest.get(target);
                if (manifestEntry) {
                    for (const stylesheet of compiledTheme.stylesheets) {
                        const href = await resolveThemeStylesheetHref(
                            stylesheet,
                            manifestEntry
                        );
                        if (href) {
                            resolvedStylesheets.push({
                                source: stylesheet,
                                href,
                            });
                        }
                    }
                }
            }

            // Keep the shared builder independent from the installed Unhead
            // version; Nuxt owns the concrete reactive-head type at this boundary.
            const head = buildThemeHead(
                target,
                compiledTheme,
                resolvedStylesheets,
                runtimeConfig.app.buildId,
                import.meta.dev
            );
            const fontHref = primaryBundledFontHref(compiledTheme.cssVariables);
            themeHead.value = (fontHref
                ? {
                      ...head,
                      link: [
                          ...head.link,
                          {
                              key: `or3-theme-font-${target}`,
                              rel: 'preload',
                              as: 'font',
                              type: 'font/woff2',
                              href: fontHref,
                              crossorigin: 'anonymous',
                          },
                      ],
                  }
                : head) as unknown as NuxtReactiveHead;
        }

        bumpResolversVersion();
        return { ...activation, status: 'applied' };
    };

    await setActiveTheme(activeTheme.value);

    const themeApi: ThemePlugin = {
        set,
        toggle,
        get: () => current.value,
        system: () => current.value,
        current: current as Ref<string>,
        activeTheme,
        resolversVersion,
        setActiveTheme,
        getResolver,
        loadTheme,
        getTheme: (themeName: string) => themeRegistry.get(themeName) || null,
        activeComponents,
        availableThemes: manifestEntries.map((entry) => ({
            name: entry.name,
            displayName: entry.displayName,
            description: entry.description,
        })),
    };

    nuxtApp.provide('theme', themeApi);
    nuxtApp.payload.iconRegistry = iconRegistry.hydrationState(manifestEntries);
    nuxtApp.provide('iconRegistry', iconRegistry);
});

function detectServerScheme(
    ssrContext: NuxtApp['ssrContext']
): 'light' | 'dark' {
    const headerValue =
        ssrContext?.event.node.req.headers['sec-ch-prefers-color-scheme'];

    if (typeof headerValue === 'string') {
        return headerValue.includes('dark') ? 'dark' : 'light';
    }

    return 'light';
}
