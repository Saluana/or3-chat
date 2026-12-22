/** Singleton, batched user theme override store. */
import { computed, onScopeDispose, ref, watch, type Ref, type WatchStopHandle } from 'vue';
import { useNuxtApp } from '#app';
import { useToast } from '#imports';
import type { ThemePlugin } from '~/theme/_shared/types';
import type { UserThemeOverrides } from './user-overrides-types';
import { EMPTY_USER_OVERRIDES } from './user-overrides-types';
import { applyMergedTheme, type MissingBackgroundImage } from './apply-merged-theme';
import { isUserFontChoice } from './font-options';
import {
    isDensityPreset,
    isElevationPreset,
    isUiScaleChoice,
} from './theme-token-presets';
import { backgroundInvalidationRevision, invalidateBackgroundToken, revokeBackgroundBlobs } from './backgrounds';
import { getLocalWorkspaceSession } from '~/composables/auth/useLocalWorkspaceSession';
import { getWorkspaceGeneration, subscribeActiveWorkspaceDb } from '~/db/client';
import { isBrowser } from '~/utils/env';

const STORAGE_KEY_LIGHT = 'or3:user-theme-overrides:light';
const STORAGE_KEY_DARK = 'or3:user-theme-overrides:dark';
const PERSIST_DELAY_MS = 50;

interface ToastPayload {
    title?: string;
    description?: string;
    color?: 'error' | 'warning' | 'success' | 'info' | 'neutral';
    timeout?: number;
}

function nuxtUiToast(): StoreState['toast'] {
    try {
        const toast = useToast();
        return {
            add: ({ timeout, ...payload }) => toast.add({ ...payload, duration: timeout }),
        };
    } catch {
        return undefined;
    }
}

type Mode = 'light' | 'dark';
type Palette = Record<Mode, Record<string, string>>;

interface StoreState {
    palette?: Palette;
    deltas: Record<Mode, UserThemeOverrides>;
    dirty: Set<Mode>;
    scope: Ref<number>;
    light: Ref<UserThemeOverrides>;
    dark: Ref<UserThemeOverrides>;
    activeMode: Ref<'light' | 'dark'>;
    templateWorkspace?: string;
    loaded: boolean;
    revision: number;
    commitQueued: boolean;
    persistTimer: ReturnType<typeof setTimeout> | null;
    stopWatch?: WatchStopHandle;
    observer?: MutationObserver;
    themePlugin?: ThemePlugin;
    toast?: { add?: (payload: ToastPayload) => void };
}

type StoreGlobal = typeof globalThis & {
    __or3UserThemeOverrides?: StoreState;
};

function createEmpty(): UserThemeOverrides {
    return typeof globalThis.structuredClone === 'function'
        ? globalThis.structuredClone(EMPTY_USER_OVERRIDES)
        : JSON.parse(JSON.stringify(EMPTY_USER_OVERRIDES));
}

function getStore(): StoreState {
    const globalStore = globalThis as StoreGlobal;
    globalStore.__or3UserThemeOverrides ??= {
        light: ref(createEmpty()),
        dark: ref(createEmpty()),
        activeMode: ref('light'),
        deltas: { light: {}, dark: {} },
        dirty: new Set(),
        scope: ref(0),
        loaded: false,
        revision: 0,
        commitQueued: false,
        persistTimer: null,
    };
    return globalStore.__or3UserThemeOverrides!;
}

function detectModeFromHtml(): 'light' | 'dark' {
    if (!isBrowser()) return 'light';
    return /\bdark\b/.test(document.documentElement.className)
        ? 'dark'
        : 'light';
}

function loadFromStorage(mode: 'light' | 'dark', workspace?: string): UserThemeOverrides | null {
    if (!isBrowser()) return null;
    try {
        const key = mode === 'light' ? STORAGE_KEY_LIGHT : STORAGE_KEY_DARK;
        const raw = localStorage.getItem(workspace ? key + ':' + workspace : key);
        if (!raw) return null;
        const parsed: unknown = JSON.parse(raw);
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
            return null;
        }
        return validatePatch(parsed as Partial<UserThemeOverrides>) as UserThemeOverrides;
    } catch (error) {
        console.warn('[user-theme-overrides] Failed to parse stored data', error);
        return null;
    }
}

function persist(store: StoreState): void {
    if (store.persistTimer) clearTimeout(store.persistTimer);
    store.persistTimer = null;
    if (!isBrowser() || !store.dirty.size) return;
    try {
        const suffix = store.templateWorkspace ? ':' + store.templateWorkspace : '';
        for (const mode of store.dirty) {
            const key = mode === 'light' ? STORAGE_KEY_LIGHT : STORAGE_KEY_DARK;
            localStorage.setItem(key + suffix, JSON.stringify(store.deltas[mode]));
            store.dirty.delete(mode);
        }
    } catch (error) {
        if (error instanceof DOMException && error.name === 'QuotaExceededError') {
            store.toast?.add?.({
                title: 'Storage Full',
                description:
                    'Could not save theme customizations. Clear browser data to free space.',
                color: 'error',
                timeout: 5000,
            });
        } else {
            console.warn('[user-theme-overrides] Failed to save', error);
        }
    }
}

const AREA_LABELS: Record<MissingBackgroundImage['area'], string> = {
    content: 'Content Layer 1',
    overlay: 'Content Layer 2',
    sidebar: 'Sidebar Background',
};
/** Each missing image is reported once per session, not on every re-apply. */
const reportedMissingImages = new Set<string>();

function notifyMissingBackgroundImages(store: StoreState, missing: MissingBackgroundImage[]): void {
    const fresh = missing.filter(({ hash }) => !reportedMissingImages.has(hash));
    if (!fresh.length) return;
    for (const { hash } of fresh) reportedMissingImages.add(hash);
    store.toast?.add?.({
        title: 'Background image not found',
        description: fresh.length === 1
            ? `${AREA_LABELS[fresh[0]!.area]} is showing the theme pattern because its image isn't available on this device. Choose another image in Appearance → Backgrounds.`
            : `${fresh.map(({ area }) => AREA_LABELS[area]).join(', ')} are showing the theme pattern because their images aren't available on this device. Choose other images in Appearance → Backgrounds.`,
        color: 'warning',
        timeout: 8000,
    });
}

function scheduleApply(store: StoreState): void {
    store.revision++;
    if (store.commitQueued) return;
    store.commitQueued = true;
    queueMicrotask(() => {
        store.commitQueued = false;
        const revision = store.revision;
        const mode = store.activeMode.value;
        const overrides = mode === 'light' ? store.light.value : store.dark.value;
        void applyMergedTheme(mode, overrides, store.themePlugin, () => revision === store.revision, {
            onMissingBackgroundImages: (missing) => notifyMissingBackgroundImages(store, missing),
        });
    });
}

function schedulePersist(store: StoreState): void {
    if (store.persistTimer) clearTimeout(store.persistTimer);
    store.persistTimer = setTimeout(() => {
        store.persistTimer = null;
        persist(store);
    }, PERSIST_DELAY_MS);
}

function backgroundUrls(value: UserThemeOverrides): Array<string | null | undefined> {
    return [
        value.backgrounds?.content?.base?.url,
        value.backgrounds?.content?.overlay?.url,
        value.backgrounds?.sidebar?.url,
    ];
}

function refreshModes(store: StoreState, modes: Mode[]) {
    const previous = new Set(modes.flatMap(mode => backgroundUrls(store[mode].value)));
    for (const mode of modes) {
        const base = createEmpty();
        if (store.palette) base.colors = { enabled: true, ...store.palette[mode] };
        const delta = store.deltas[mode];
        const next = { ...base, ...delta, colors: { ...base.colors, ...delta.colors } };
        store[mode].value = next;
    }
    // Check both final modes together, including presets that move an image.
    const retained = new Set([...backgroundUrls(store.light.value), ...backgroundUrls(store.dark.value)]);
    for (const url of previous) {
        if (url?.startsWith('internal-file://') && !retained.has(url)) {
            invalidateBackgroundToken(url.slice('internal-file://'.length));
        }
    }
}

function loadModes(store: StoreState) {
    for (const mode of ['light', 'dark'] as const) {
        store.deltas[mode] = loadFromStorage(mode, store.templateWorkspace) ?? {};
    }
}

function initializeStore(store: StoreState): void {
    if (store.loaded || !isBrowser()) return;
    const nuxtApp = useNuxtApp() as unknown as {
        $theme?: ThemePlugin;
        $toast?: { add?: (payload: ToastPayload) => void };
    };
    store.themePlugin = nuxtApp.$theme;
    // Nuxt UI exposes toasts through useToast(); $toast is kept for hosts that provide one.
    store.toast = nuxtApp.$toast ?? nuxtUiToast();
    loadModes(store);
    refreshModes(store, ['light', 'dark']);
    store.activeMode.value = detectModeFromHtml();
    const resetBackgrounds = () => {
        store.scope.value++;
        revokeBackgroundBlobs();
        reportedMissingImages.clear();
        scheduleApply(store);
    };
    const stopWorkspace = subscribeActiveWorkspaceDb(resetBackgrounds);
    const stopIdentity = watch(() => getLocalWorkspaceSession()?.user?.id, resetBackgrounds, { flush: 'sync' });

    store.stopWatch = watch(
        [
            store.light,
            store.dark,
            store.activeMode,
            backgroundInvalidationRevision,
            () => (store.themePlugin as Partial<ThemePlugin> | undefined)?.resolversVersion?.value,
        ],
        () => scheduleApply(store),
        { deep: true, flush: 'sync' }
    );

    const contrast = () => document.documentElement.className.match(/(?:high|medium)-contrast/)?.[0];
    let lastContrast = contrast();
    store.observer = new MutationObserver(() => {
        const nextContrast = contrast();
        if (nextContrast !== lastContrast) {
            lastContrast = nextContrast;
            scheduleApply(store);
        }
        const mode = detectModeFromHtml();
        if (mode !== store.activeMode.value) store.activeMode.value = mode;
    });
    store.observer.observe(document.documentElement, {
        attributes: true,
        attributeFilter: ['class'],
    });
    store.loaded = true;
    scheduleApply(store);

    if (import.meta.hot) {
        import.meta.hot.dispose(() => {
            store.stopWatch?.();
            stopWorkspace();
            stopIdentity();
            store.observer?.disconnect();
            if (store.persistTimer) clearTimeout(store.persistTimer);
            revokeBackgroundBlobs();
            delete (globalThis as StoreGlobal).__or3UserThemeOverrides;
        });
    }
}

export function useUserThemeOverrides() {
    const store = getStore();
    initializeStore(store);
    const current = computed(() =>
        store.activeMode.value === 'light' ? store.light.value : store.dark.value
    );

    function replace(mode: Mode, delta: UserThemeOverrides) {
        if (JSON.stringify(store.deltas[mode]) === JSON.stringify(delta)) return false;
        store.deltas[mode] = delta;
        store.dirty.add(mode);
        return true;
    }

    function setForMode(mode: Mode, patch: Partial<UserThemeOverrides>) {
        const validated = validatePatch(patch);
        const delta = deepMerge(store.deltas[mode], validated);
        // Only an explicit undefined URL resets the layer. Omitted URLs are
        // ordinary partial edits, and null still means hide the theme image.
        const backgrounds = patch.backgrounds;
        const content = delta.backgrounds?.content;
        for (const key of ['base', 'overlay'] as const) {
            const layer = backgrounds?.content?.[key];
            if (content && layer && 'url' in layer && layer.url === undefined) {
                const replacement = validated.backgrounds?.content?.[key];
                if (replacement && Object.keys(replacement).length) content[key] = replacement;
                else delete content[key];
            }
        }
        if (backgrounds?.content && content && !Object.keys(content).length) {
            delete delta.backgrounds!.content;
        }
        const sidebar = backgrounds?.sidebar;
        if (sidebar && 'url' in sidebar && sidebar.url === undefined && delta.backgrounds) {
            const replacement = validated.backgrounds?.sidebar;
            if (replacement && Object.keys(replacement).length) delta.backgrounds.sidebar = replacement;
            else delete delta.backgrounds.sidebar;
        }
        if (replace(mode, delta)) {
            refreshModes(store, [mode]);
            schedulePersist(store);
        }
    }

    function set(patch: Partial<UserThemeOverrides>) {
        setForMode(store.activeMode.value, patch);
    }

    function reset(mode: Mode = store.activeMode.value) {
        if (replace(mode, {})) {
            refreshModes(store, [mode]);
            schedulePersist(store);
        }
    }

    function resetAll() {
        reset('light');
        reset('dark');
    }

    function applyPreset(light: UserThemeOverrides, dark: UserThemeOverrides) {
        const changedLight = replace('light', validatePatch(light));
        const changedDark = replace('dark', validatePatch(dark));
        if (!changedLight && !changedDark) return;
        refreshModes(store, ['light', 'dark']);
        persist(store);
    }

    function switchMode(mode: 'light' | 'dark') {
        if (mode === store.activeMode.value) return;
        store.activeMode.value = mode;
        (store.themePlugin as Partial<ThemePlugin> | undefined)?.set?.(mode);
    }

    function reapply() {
        scheduleApply(store);
    }

    return {
        setWorkspacePalette(workspace: string | undefined, appearance?: Palette) {
            if (store.templateWorkspace === workspace &&
                JSON.stringify(store.palette) === JSON.stringify(appearance)) return;
            if (store.templateWorkspace !== workspace) {
                persist(store);
                store.dirty.clear();
                store.scope.value++;
                store.templateWorkspace = workspace;
                loadModes(store);
            }
            store.palette = appearance && { light: { ...appearance.light }, dark: { ...appearance.dark } };
            refreshModes(store, ['light', 'dark']);
        },
        scope: store.scope,
        setForMode,
        overrides: current,
        light: store.light,
        dark: store.dark,
        activeMode: store.activeMode,
        set,
        reset,
        resetAll,
        applyPreset,
        switchMode,
        reapply,
    };
}

function validatePatch(patch: Partial<UserThemeOverrides>): Partial<UserThemeOverrides> {
    const result = deepMerge({} as UserThemeOverrides, patch);
    if (result.typography?.baseFontPx !== undefined) {
        result.typography.baseFontPx = Math.max(
            14,
            Math.min(24, result.typography.baseFontPx)
        );
    }
    if (
        result.typography?.uiScale !== undefined &&
        !isUiScaleChoice(result.typography.uiScale)
    ) {
        delete result.typography.uiScale;
    }
    for (const key of ['bodyFont', 'headingFont'] as const) {
        const value = result.typography?.[key];
        if (value !== undefined && !isUserFontChoice(value)) {
            delete result.typography![key];
        }
    }
    for (const key of [
        'borderWidthSubtlePx',
        'borderWidthPx',
        'borderWidthStrongPx',
    ] as const) {
        const value = result.shape?.[key];
        if (value !== undefined) {
            result.shape![key] = Math.max(0, Math.min(6, value));
        }
    }
    for (const key of [
        'borderRadiusSmallPx',
        'borderRadiusPx',
        'borderRadiusLargePx',
    ] as const) {
        const value = result.shape?.[key];
        if (value !== undefined) {
            result.shape![key] = Math.max(0, Math.min(32, value));
        }
    }
    for (const layer of [
        result.backgrounds?.content?.base,
        result.backgrounds?.content?.overlay,
        result.backgrounds?.sidebar,
    ]) {
        if (layer?.opacity !== undefined) {
            layer.opacity = Math.max(0, Math.min(1, layer.opacity));
        }
    }
    for (const group of ['density', 'elevation'] as const) {
        const value = result[group];
        if (!value) continue;
        if (value.enabled !== undefined && typeof value.enabled !== 'boolean') {
            delete value.enabled;
        }
        if (
            value.preset !== undefined &&
            (group === 'density'
                ? !isDensityPreset(value.preset)
                : !isElevationPreset(value.preset))
        ) {
            delete value.preset;
        }
    }
    return result;
}

function mergeRecords(
    base: Record<string, unknown>,
    patch: Record<string, unknown>
): Record<string, unknown> {
    const result = { ...base } as Record<string, unknown>;
    for (const [key, value] of Object.entries(patch)) {
        if (value === undefined) continue;
        const previous = result[key];
        result[key] =
            value !== null &&
            typeof value === 'object' &&
            !Array.isArray(value)
                ? mergeRecords(
                      previous && typeof previous === 'object' && !Array.isArray(previous)
                          ? (previous as Record<string, unknown>)
                          : {},
                      value as Record<string, unknown>
                  )
                : value;
    }
    return result;
}

function deepMerge(
    base: UserThemeOverrides,
    patch: Partial<UserThemeOverrides>
): UserThemeOverrides {
    return mergeRecords(
        base as unknown as Record<string, unknown>,
        patch as unknown as Record<string, unknown>
    ) as unknown as UserThemeOverrides;
}

/** Keep independent slider edits scoped to their originating workspace and mode. */
export function useThemeEditTimers() {
    const { activeMode, scope, setForMode } = useUserThemeOverrides();
    const pending = new Map<string, { timer: ReturnType<typeof setTimeout>; commit: () => void }>();
    function cancel(key: string) {
        clearTimeout(pending.get(key)?.timer);
        pending.delete(key);
    }
    function flush() {
        for (const edit of pending.values()) edit.commit();
    }
    function clear() {
        for (const key of pending.keys()) cancel(key);
    }
    watch(activeMode, flush, { flush: 'sync' });
    watch(scope, clear, { flush: 'sync' });
    onScopeDispose(flush);
    function schedule(key: string, patch: Partial<UserThemeOverrides>, delay: number) {
        cancel(key);
        const mode = activeMode.value;
        const generation = getWorkspaceGeneration();
        const commit = () => {
            cancel(key);
            if (generation === getWorkspaceGeneration()) setForMode(mode, patch);
        };
        pending.set(key, { timer: setTimeout(commit, delay), commit });
    }
    return { schedule, cancel };
}
