import { getDb, getWorkspaceGeneration, subscribeActiveWorkspaceDb } from '~/db/client';
import { prefetchNavigationView } from '~/utils/sidebar/prefetch-view';
import { ref, shallowRef, watch } from 'vue';
import {
    defineNuxtPlugin,
    onNuxtReady,
    useAppConfig,
    useColorMode,
    useRuntimeConfig,
} from '#imports';
import { createThemeRuntimeRegistry } from '~/theme/_shared/theme-runtime-registry';
import type { CompiledTheme, ThemePlugin, ThemeSwitchResult } from '~/theme/_shared/types';
import {
    createThemeBehaviorHost,
    sourceThemeBehaviorModules,
} from '~/theme/_shared/theme-behavior';
import {
    applyThemeClasses,
    removeThemeClasses,
    deactivateThemeCSS,
    loadThemeCSS,
    activateThemeCSS,
    unloadThemeCSS,
} from '~/theme/_shared/css-selector-runtime';
import { revokeBackgroundBlobs } from '~/core/theme/backgrounds';
import {
    loadThemeManifest,
    prewarmThemeStylesheets,
    activateThemeStylesheets,
    deactivateThemeStylesheets,
    unloadThemeStylesheets,
    type ThemeManifestEntry,
} from '~/theme/_shared/theme-manifest';
import { iconRegistry, type IconRegistryState } from '~/theme/_shared/icon-registry';
import { useSessionContext } from '~/composables/auth/useSessionContext';
import { useThemeSelection } from '~/composables/useThemeSelection';
import { pickDefaultTheme } from '~/theme/_shared/default-theme';
import { FALLBACK_THEME_NAME } from '~/theme/_shared/constants';
import { readCookie, sanitizeThemeName } from '~/theme/_shared/theme-core';
import {
    cloneDeep,
    computeEffectiveAppConfig,
    replaceReactiveObject,
    sameConfigValue,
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
    const sessionData = useSessionContext({ autoLoad: false }).data;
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
    const cleanupAll = () => {
        while (cleanupCallbacks.length > 0) {
            const cleanup = cleanupCallbacks.pop();
            try {
                cleanup?.();
            } catch (error) {
                console.error('[theme] cleanup failed', error);
            }
        }
    };
    nuxtApp.vueApp.onUnmount(cleanupAll);
    if (import.meta.hot) import.meta.hot.dispose(cleanupAll);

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
    if (initialPatch && typeof initialPatch === 'object' && Object.keys(initialPatch).length) {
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
            } else if (!sameConfigValue(current, value)) {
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

    function readStorage(key: string) {
        try { return localStorage.getItem(key); } catch { return null; }
    }
    function writeStorage(key: string, value: string) {
        try { localStorage.setItem(key, value); } catch { /* optional cache */ }
    }
    function cookie(key: string) {
        try { return readCookie(document.cookie, key); } catch { return null; }
    }
    function writeCookie(key: string, value: string) {
        try {
            document.cookie = `${key}=${encodeURIComponent(value)}; path=/; max-age=31536000; SameSite=Lax`;
        } catch { /* Cookies can be blocked independently of KV. */ }
    }
    // SSR may have already updated both cookies before this script runs.
    const migratedFrom = nuxtApp.payload.data?.__or3ThemeMigratedFrom;
    const previousDefaultStored = typeof migratedFrom === 'string' ? migratedFrom :
        readStorage(previousDefaultStorageKey) || cookie(previousDefaultCookieKey);
    const startupCookie = cookie(activeThemeCookieKey);
    const startupGeneration = getWorkspaceGeneration();
    const startupOwner = authOwner();
    let userIntentRevision = 0;
    const startupIntent = userIntentRevision;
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

    /** Shown in place of this page's own choice, and never saved. See `follow` below. */
    let followed: { readonly mode: string; ownTheme: string } | null = null;
    /** Set without its `preference`, which color mode would save. Readonly only in the module's types. */
    const shownMode: { value: string } = colorMode;

    const read = () => {
        if (followed) return followed.mode;
        // Nuxt temporarily writes its SSR preference to storage while unknown.
        // Keep the pre-paint script's resolved class until hydration restores it.
        const scheme = colorMode.unknown
            ? THEME_CLASSES.find(name => root.classList.contains(name))
            : readStorage(storageKey);
        return scheme && THEME_CLASSES.includes(scheme) ? scheme : null;
    };
    const current = ref(read() || getSystemPref());
    apply(current.value);

    const set = (name: string) => {
        // Saved for later while another page's mode is shown.
        if (!followed) {
            current.value = name;
            apply(name);
        }
        colorMode.preference = name;
        writeStorage(storageKey, name);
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
    // Color mode puts the saved mode back on every navigation. Sync, so it never reaches the page.
    registerCleanup(watch(() => colorMode.value, value => {
        if (followed && value !== followed.mode) shownMode.value = followed.mode;
    }, { flush: 'sync' }));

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
    let needsResourceRetry = false;
    const syncActiveComponents = (next: typeof activeComponents.value) => {
        const currentMap = activeComponents.value;
        const keys = Object.keys(next) as Array<keyof typeof next>;
        const unchanged =
            keys.length === Object.keys(currentMap).length &&
            keys.every((k) => currentMap[k] === next[k]);
        if (!unchanged) {
            activeComponents.value = next;
        }
    };

    function authOwner() {
        const payload = sessionData.value;
        if (!payload) return null;
        const session = payload.session;
        return JSON.stringify([session?.authenticated, session?.user?.id, session?.workspace?.id,
            session?.authorizationRevision, session?.role, payload.appAccessAllowed]);
    }
    // An unresolved session is not an account yet, so its first answer cannot
    // make work stale. DB and generation checks still fence workspace changes.
    const ownerUnchanged = (owner: ReturnType<typeof authOwner>) =>
        owner === null || owner === authOwner();

    let templateWorkspace: string | null = null;
    // Until the defaults response confirms ownership, don't put a manual
    // workspace selection into personal KV or the global boot cookie.
    let pendingTemplate: {
        workspace: string;
        generation: number;
        owner: ReturnType<typeof authOwner>;
        db: ReturnType<typeof getDb>;
        choice?: string;
        intent: number;
    } | null = null;
    const currentTemplateRequest = () => pendingTemplate &&
        pendingTemplate.generation === getWorkspaceGeneration() &&
        pendingTemplate.owner === authOwner() && pendingTemplate.db === getDb() ? pendingTemplate : null;
    let restorePending = false;
    let transitionRevision = 0;
    function freezeTransitions() {
        const revision = ++transitionRevision;
        root.setAttribute('data-theme-switching', '');
        requestAnimationFrame(() => requestAnimationFrame(() => {
            if (revision === transitionRevision) root.removeAttribute('data-theme-switching');
        }));
    }

    function persistChoice(target: string, db: ReturnType<typeof getDb>, manual = true) {
        if (templateWorkspace) {
            const owner = sessionData.value;
            if (owner?.appAccessAllowed && owner.session?.workspace?.id === templateWorkspace) {
                writeStorage(activeThemeStorageKey + ':' + templateWorkspace, target);
            }
            return;
        }
        const pending = currentTemplateRequest();
        if (manual && pending && pending.db === db) {
            pending.choice = target;
            return;
        }
        writeCookie(activeThemeCookieKey, target);
        void selectionRepository.setSelectedTheme(target, db).catch(error => {
            console.warn('[theme] Could not save theme selection', error);
        });
    }

    const stageSelectorCSS = (name: string) => loadThemeCSS(name, runtimeConfig.app.buildId, {
        required: true, stageOnly: true,
    });

    async function warmFonts(theme: CompiledTheme, onlyMissing: boolean) {
        const fonts = document.fonts;
        if (!fonts?.load) return;
        const families = new Set<string>();
        for (const match of theme.cssVariables.matchAll(/--font-(?:sans|display|heading):\s*([^,;]+)/g)) {
            const family = match[1]?.trim();
            if (family) families.add(`16px ${family}`);
        }
        const loads = Array.from(families, async font => {
            if (!onlyMissing || !fonts.check?.(font)) await fonts.load(font);
        });
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
            await Promise.race([
                Promise.allSettled(loads),
                new Promise(resolve => { timer = setTimeout(resolve, 150); }),
            ]);
        } finally {
            clearTimeout(timer);
        }
    }

    async function setActiveTheme(
        themeName: string, isValid?: () => boolean, persist = true,
        source: 'user' | 'reconcile' | 'template' | 'hydrate' | 'follow' = 'user',
        commitPalette?: () => void
    ): Promise<ThemeSwitchResult> {
        const capturedDb = getDb();
        const generation = getWorkspaceGeneration();
        const owner = authOwner();
        const result = (status: ThemeSwitchResult['status'], reason?: string, error?: unknown): ThemeSwitchResult => ({
            ok: status === 'applied' || status === 'noop', status, activeTheme: activeTheme.value, reason, error,
        });
        if (isValid && !isValid()) return result('superseded');
        if (source === 'user') userIntentRevision++;
        const transaction = activationCoordinator.begin();
        const canCommit = () => transaction.isCurrent() && generation === getWorkspaceGeneration() &&
            capturedDb === getDb() && ownerUnchanged(owner) && (isValid?.() ?? true);
        const previousThemeName = activeTheme.value;
        const requested = sanitizeTheme(themeName);
        if (!requested || (disabledThemes.has(requested) && (source === 'user' || requested !== DEFAULT_THEME))) {
            return result('failed', requested ? 'disabled' : 'unavailable');
        }
        // This page's own theme is remembered and waits until it stops following.
        if (followed && source !== 'follow' && source !== 'hydrate') {
            if (!canCommit()) return result('superseded');
            followed.ownTheme = requested;
            commitPalette?.();
            if (persist) persistChoice(requested, capturedDb, source === 'user');
            return result('noop');
        }
        if (requested === appliedThemeName && !needsResourceRetry) {
            if (!canCommit()) return result('superseded');
            commitPalette?.();
            if (persist) persistChoice(requested, capturedDb, source === 'user');
            return result('noop');
        }

        const requestedManifest = themeManifest.get(requested);
        if (!requestedManifest) return result('failed', 'unavailable');
        const staged = prewarmThemeStylesheets(requestedManifest);
        // Observe early failures even if module loading fails or falls back.
        void staged.catch(() => {});
        const activation = await setActiveThemeSafe(requested, {
            availableThemes, defaultTheme: DEFAULT_THEME, previousTheme: previousThemeName,
            allowFallback: appliedThemeName === null && source === 'hydrate',
            ensureLoaded: ensureThemeLoaded,
        });
        const currentRequest = canCommit();
        if ((!activation.ok || activation.activeTheme !== requested || !currentRequest) &&
            appliedThemeName !== requested) {
            deactivateThemeStylesheets(requested);
        }
        if (!currentRequest) return result('superseded');
        if (!activation.ok) return result('failed', activation.reason, activation.error);

        const target = activation.activeTheme;
        const theme = themeRegistry.get(target);
        const manifest = themeManifest.get(target);
        if (!theme || !manifest) return result('failed', 'unavailable');
        const components = createThemeComponentMap(manifest.dirName, theme.customComponents);
        const composer = components['chat-input'];
        const discard = () => {
            // A newer transaction may already have committed this same target.
            if (activeTheme.value === target) return;
            deactivateThemeStylesheets(target);
            deactivateThemeCSS(target);
        };
        let resourceFailure = false;
        try {
            await Promise.all([
                target === requested ? staged : prewarmThemeStylesheets(manifest),
                source !== 'hydrate' && warmFonts(theme, true),
                theme.hasStyleSelectors && stageSelectorCSS(target),
                composer !== CORE_APP_COMPONENT_DEFAULTS['chat-input'] && prefetchNavigationView(composer),
            ]);
        } catch (error) {
            discard();
            if (!canCommit()) return result('superseded');
            if (source !== 'hydrate' || target !== renderedTheme) return result('failed', 'resources', error);
            // The SSR component tree and app config remain authoritative even
            // when a required stylesheet cannot be recovered during hydration.
            resourceFailure = true;
            console.warn('[theme] Could not restore all SSR theme resources', error);
        }
        if (!canCommit()) {
            discard();
            return result('superseded');
        }

        if (appliedThemeName !== null && appliedThemeName !== target) freezeTransitions();
        if (shouldReleasePreviousThemeResources(previousThemeName, target)) {
            removeThemeClasses(previousThemeName);
            deactivateThemeCSS(previousThemeName);
            deactivateThemeStylesheets(previousThemeName);
        }
        activateThemeStylesheets(target);
        if (theme.hasStyleSelectors) activateThemeCSS(target);
        else unloadThemeCSS(target);
        commitPalette?.();
        activeTheme.value = target;
        iconRegistry.setActiveTheme(target);
        applyEffectiveAppConfig(theme, themeAppConfigOverrides.get(target));
        if (root.getAttribute('data-theme') !== target) root.setAttribute('data-theme', target);
        if (theme.cssSelectors) applyThemeClasses(target, theme.cssSelectors);
        if (theme.cssVariables) injectThemeVariables(target, theme.cssVariables);
        syncActiveComponents(components);
        bumpResolversVersion();
        appliedThemeName = target;
        needsResourceRetry = resourceFailure;
        void behaviorHost.activate(target, manifest.dirName, theme.behavior);
        if (persist && activation.reason === 'requested' && canCommit()) persistChoice(target, capturedDb, source === 'user');
        return result('applied', activation.reason);
    }

    function enabledStoredTheme(stored: string | null) {
        const safe = sanitizeTheme(stored);
        return safe && !disabledThemes.has(safe) ? safe : null;
    }

    async function reconcile(startup: boolean) {
        const generation = startup ? startupGeneration : getWorkspaceGeneration();
        const intent = startup ? startupIntent : userIntentRevision;
        const owner = startup ? startupOwner : authOwner();
        const valid = () => generation === getWorkspaceGeneration() && intent === userIntentRevision &&
            ownerUnchanged(owner) && !templateWorkspace;
        await (startup ? kvSelectionPromise : selectionRepository.ensureLoaded());
        // A failed read is not an absent choice. Keep the rendered state and
        // leave the migration marker untouched so the next load can retry.
        if (!valid() || !selectionRepository.isLoaded()) return;
        const stored = selectionRepository.selectedTheme.value || (startup ? startupCookie : null);
        const migrate = startup && !!previousDefaultStored && previousDefaultStored !== DEFAULT_THEME &&
            (!stored || stored === previousDefaultStored);
        const preferred = migrate ? DEFAULT_THEME : enabledStoredTheme(stored) || DEFAULT_THEME;
        const outcome = await setActiveTheme(preferred, valid, migrate, 'reconcile');
        if (!valid() || !outcome.ok) return;
        if (startup) {
            writeStorage(previousDefaultStorageKey, DEFAULT_THEME);
            writeCookie(previousDefaultCookieKey, DEFAULT_THEME);
        }
        if (!migrate && (stored === preferred || (!startup && !stored))) {
            writeCookie(activeThemeCookieKey, preferred);
        }
    }

    registerCleanup(subscribeActiveWorkspaceDb(({ oldWorkspaceId, newWorkspaceId }) => {
        activationCoordinator.supersede();
        pendingTemplate = null;
        if (templateWorkspace && oldWorkspaceId === newWorkspaceId && newWorkspaceId === templateWorkspace) return;
        templateWorkspace = null;
        restorePending = false;
        void reconcile(false);
    }));
    registerCleanup(() => {
        activationCoordinator.supersede();
        userIntentRevision++;
        root.removeAttribute('data-theme-switching');
    });

    const warmed = new Map<string, Promise<void>>();
    async function prewarmTheme(name: string) {
        const entry = themeManifest.get(name);
        if (!entry || disabledThemes.has(name) || name === appliedThemeName) return;
        const key = `${name}:${current.value}`;
        const existing = warmed.get(key);
        if (existing) return existing;
        const task = Promise.all([
            prewarmThemeStylesheets(entry),
            loadTheme(name).then(async theme => {
                if (!theme) {
                    warmed.delete(key);
                    return;
                }
                await Promise.all([
                    theme.hasStyleSelectors && stageSelectorCSS(name),
                    warmFonts(theme, false),
                    warmImages(theme),
                ]);
            }),
        ]).then(() => {}).catch(() => { warmed.delete(key); });
        warmed.set(key, task);
        return task;
    }

    async function warmImages(theme: CompiledTheme) {
        const backgrounds = theme.backgrounds;
        const dark = current.value.startsWith('dark') ? backgrounds?.dark : undefined;
        const images = new Set<string>();
        for (const layer of [
            dark?.content?.base ?? backgrounds?.content?.base,
            dark?.content?.overlay ?? backgrounds?.content?.overlay,
            dark?.sidebar ?? backgrounds?.sidebar,
            dark?.headerGradient ?? backgrounds?.headerGradient,
            dark?.bottomNavGradient ?? backgrounds?.bottomNavGradient,
        ]) {
            if (layer?.image?.startsWith('/') && !layer.image.startsWith('//')) images.add(layer.image);
        }
        await Promise.all(Array.from(images, async src => {
            const image = new Image();
            image.src = src;
            await image.decode?.().catch(() => {});
        }));
    }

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
        prewarmTheme,
        getUserIntentRevision: () => userIntentRevision,
        beginTemplateResolution(workspace) {
            const previous = currentTemplateRequest();
            if (previous?.workspace === workspace) return;
            pendingTemplate = { workspace, generation: getWorkspaceGeneration(),
                owner: authOwner(), db: getDb(), intent: userIntentRevision };
        },
        clearTemplateOwner() {
            if (templateWorkspace) restorePending = true;
            templateWorkspace = null;
            pendingTemplate = null;
        },
        async setTemplateWorkspace(workspace, base, isValid, commitPalette, requestIntent = userIntentRevision) {
            if (!isValid()) return;
            const pending = currentTemplateRequest();
            const manualIntent = requestIntent !== userIntentRevision ||
                (pending !== null && pending.intent !== userIntentRevision);
            const restore = !!templateWorkspace || restorePending;
            templateWorkspace = workspace;
            pendingTemplate = null;
            restorePending = false;
            if (pending?.choice) persistChoice(pending.choice, pending.db);
            const generation = getWorkspaceGeneration();
            const owner = authOwner();
            const stillOwned = () => isValid() && owner === authOwner() &&
                generation === getWorkspaceGeneration() && workspace === templateWorkspace;
            const intent = userIntentRevision;
            const valid = () => stillOwned() && intent === userIntentRevision;
            let paletteCommitted = false;
            const applyPalette = () => {
                if (!paletteCommitted && stillOwned()) {
                    commitPalette?.();
                    paletteCommitted = true;
                }
            };
            // Ownership and palette remain valid even if a user selected
            // another base during the fetch. Never supersede their activation.
            if (manualIntent || (!workspace && !restore)) {
                applyPalette();
                return;
            }
            if (!workspace) {
                await selectionRepository.ensureLoaded();
                if (!selectionRepository.isLoaded()) return;
            }
            if (!valid()) {
                applyPalette();
                return;
            }
            const stored = workspace
                ? readStorage(activeThemeStorageKey + ':' + workspace) || base
                : selectionRepository.selectedTheme.value;
            const preferred = enabledStoredTheme(stored) || DEFAULT_THEME;
            await setActiveTheme(preferred, valid, false, 'template', applyPalette);
            // A later user selection may have superseded the base load, but
            // that alone is not permission to discard the workspace palette.
            if (intent !== userIntentRevision) applyPalette();
        },
        setActiveTheme, // Function to switch themes
        async follow(look) {
            if (!look && !followed) return;
            // A saved theme may still be on its way when this starts.
            const saved = !templateWorkspace && selectionRepository.isLoaded()
                ? enabledStoredTheme(selectionRepository.selectedTheme.value) : null;
            const ownTheme = followed?.ownTheme ?? saved ?? activeTheme.value;
            const mine = followed = look && THEME_CLASSES.includes(look.mode) ? { mode: look.mode, ownTheme } : null;
            const mode = read() || getSystemPref();
            current.value = mode;
            apply(mode);
            shownMode.value = mode;
            // A theme this build doesn't have changes nothing but the mode.
            const theme = (mine && enabledStoredTheme(look?.theme ?? null)) || ownTheme;
            await setActiveTheme(theme, () => followed === mine, false, 'follow');
        },
        getResolver, // Function to get resolver for a theme
        loadTheme, // Function to dynamically load a theme
        getTheme: (themeName: string) => themeRegistry.get(themeName) || null, // Get cached theme
        activeComponents,
        availableThemes: manifestEntries.map((entry) => ({
            name: entry.name,
            displayName: entry.displayName,
            description: entry.description,
            swatches: entry.swatches,
        })),
    };

    nuxtApp.provide('theme', themeApi);

    // Apply only the server-rendered theme before hydration (loading only that
    // theme's chunk, not an extra copy of DEFAULT_THEME). Once Nuxt has mounted,
    // reconcile against KV/localStorage without blocking initial hydration.
    await setActiveTheme(renderedTheme, undefined, false, 'hydrate');
    onNuxtReady(() => reconcile(true));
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
