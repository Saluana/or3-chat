import {
    reactive,
    computed,
    readonly,
    shallowRef,
    markRaw,
    isReactive,
    toRaw,
    type Component,
    type ComputedRef,
    type DeepReadonly,
    type ShallowRef,
} from 'vue';
import {
    mergePluginGatePolicy,
    type PluginGatePolicy,
} from '~~/shared/plugins/access-policy';
import {
    createRegistrationHandle,
    type RegistrationHandle,
} from '~~/shared/plugins/registration-handle';
import { loadNavigationCode } from '~/utils/navigation-load';
import { getPluginGateDecision } from '~/utils/plugins/access-gate';
import type { IconToken } from '~/config/icon-tokens';
import { getContributionSurfaceSelection } from '~/composables/plugins/contribution-surface-selection';
import { getContributionSurfaceKernel } from '~/composables/plugins/contribution-surface-kernel';
import type {
    DashboardNavigationError,
    DashboardNavigationResult,
    DashboardNavigationState,
    UseDashboardNavigationOptions,
} from '~/core/dashboard/dashboard-navigation-types';

export type {
    DashboardNavigationError,
    DashboardNavigationErrorCode,
    DashboardNavigationResult,
    DashboardNavigationState,
    UseDashboardNavigationOptions,
} from '~/core/dashboard/dashboard-navigation-types';
export {
    getPluginCapabilities,
    hasAllCapabilities,
    hasAnyCapability,
    hasCapability,
} from '~/core/dashboard/plugin-capabilities';

export interface DashboardPlugin {
    /** Unique id across all dashboard plugins */
    id: string;
    /** Icon name (Iconify) shown in the grid */
    icon: string;
    /** Optional theme token; resolves at render time instead of registration. */
    iconToken?: IconToken;
    /** Optional validated app image URL. The Iconify icon remains the fallback. */
    image?: string;
    /** Short label shown under the icon */
    label: string;
    /** Optional longer description (tooltip or detail panel later) */
    description?: string;
    /** Optional order (lower = earlier). Defaults to 200. */
    order?: number;
    /** Optional click handler when user activates the icon. */
    handler?: (ctx: { id: string }) => void | Promise<void>;
    /** Optional pages declared inline on registration (normalized into page registry). */
    pages?: DashboardPluginPage[];
    /**
     * Optional capability declarations for permission-based access control.
     * Standard capabilities:
     * - 'canReadMessages': Read chat messages/history
     * - 'canWriteDocs': Create/modify documents
     * - 'canSend': Send messages or trigger AI operations
     * - 'canReadFiles': Access file attachments
     * - 'canWriteFiles': Upload or modify files
     * - 'canManageThreads': Create/delete/modify threads
     * - 'canAccessSettings': Read or modify app settings
     */
    capabilities?: string[];
    /** Optional access gate policy for this plugin. */
    access?: PluginGatePolicy;
    /** Owning installable plugin id used for workspace policy lookup. */
    pluginId?: string;
}

export interface DashboardPluginPage {
    /** Unique within the plugin. */
    id: string;
    /** Display title. */
    title: string;
    /** Optional icon for page navigation lists. */
    icon?: string;
    /** Optional theme token for the page's navigation icon. */
    iconToken?: IconToken;
    /** Optional validated app image URL. */
    image?: string;
    /** Ordering (lower first). Defaults to 200. */
    order?: number;
    /** Optional description used in landing list. */
    description?: string;
    /** Component or async factory returning component (lazy loaded). */
    component: Component | (() => Promise<{ default?: Component } | Component>);
    /** Optional access gate policy for this page. */
    access?: PluginGatePolicy;
    /** Whether this page is currently available in the active client. */
    isAvailable?: () => boolean;
}

type DashboardGlobals = typeof globalThis & {
    __or3DashboardPluginsRegistry?: Map<string, DashboardPlugin>;
    __or3DashboardPluginPagesRegistry?: Map<
        string,
        Map<string, DashboardPluginPage>
    >;
    __or3DashboardNavigationRuntime?: DashboardNavigationRuntime;
    __or3DashboardNavigationRuntimeV2?: DashboardNavigationRuntime;
    __or3DashboardV2PageBuckets?: Set<string>;
    __or3DashboardRegistryListeners?: Set<() => void>;
    __or3DashboardRegistryKernelUnsubscribes?: Array<() => void>;
};

type OwnedDashboardPlugin = {
    plugin: DashboardPlugin;
    owner: symbol;
};

// Global singleton (survives HMR)
const g = globalThis as DashboardGlobals & {
    __or3DashboardPluginsOwnedRegistry?: Map<string, OwnedDashboardPlugin>;
};
const ownedRegistry: Map<string, OwnedDashboardPlugin> =
    g.__or3DashboardPluginsOwnedRegistry ??
    (g.__or3DashboardPluginsOwnedRegistry = new Map<string, OwnedDashboardPlugin>());
// Back-compat alias used by existing helpers that still expect a plugin map.
const registry: Map<string, DashboardPlugin> =
    g.__or3DashboardPluginsRegistry ??
    (g.__or3DashboardPluginsRegistry = new Map<string, DashboardPlugin>());

// Reactive projection for consumers
const reactiveList = reactive<{ items: DashboardPlugin[] }>({ items: [] });

// Pages registry (per plugin -> page map)
const pageRegistry: Map<string, Map<string, DashboardPluginPage>> =
    g.__or3DashboardPluginPagesRegistry ??
    (g.__or3DashboardPluginPagesRegistry = new Map<string, Map<string, DashboardPluginPage>>());

const reactivePages = reactive<{ [pluginId: string]: DashboardPluginPage[] }>(
    {}
);
const dashboardRegistryListeners =
    g.__or3DashboardRegistryListeners ??
    (g.__or3DashboardRegistryListeners = new Set<() => void>());

function notifyDashboardRegistryChange(): void {
    for (const listener of [...dashboardRegistryListeners]) {
        try {
            listener();
        } catch {
            // Dashboard observers are isolated from registry mutations.
        }
    }
}

export function subscribeDashboardRegistry(listener: () => void): () => void {
    dashboardRegistryListeners.add(listener);
    return () => dashboardRegistryListeners.delete(listener);
}

// Order constant (avoid magic number repetition)
const DEFAULT_ORDER = 200;

interface DashboardPageContribution {
    readonly pluginId: string;
    readonly page: DashboardPluginPage;
}

function normalizeDashboardPlugin(plugin: DashboardPlugin): DashboardPlugin {
    return Object.freeze({
        ...plugin,
        pages: plugin.pages ? [...plugin.pages] : undefined,
    }) as DashboardPlugin;
}

function normalizeDashboardPage(
    page: DashboardPluginPage
): DashboardPluginPage {
    let component = page.component;
    if (isReactive(component)) component = toRaw(component);
    if (typeof component === 'object') {
        component = markRaw(component) as typeof component;
    }
    return Object.freeze({ ...page, component });
}

function dashboardPageContributionId(pluginId: string, pageId: string): string {
    return JSON.stringify([pluginId, pageId]);
}

const pluginV2Kernel = getContributionSurfaceKernel<DashboardPlugin>(
    'dashboard',
    {
        getId: (plugin) => plugin.id,
        normalize: normalizeDashboardPlugin,
        compare: (left, right) =>
            (left.order ?? DEFAULT_ORDER) -
            (right.order ?? DEFAULT_ORDER),
    },
    'plugins'
);
const pageV2Kernel = getContributionSurfaceKernel<DashboardPageContribution>(
    'dashboard',
    {
        getId: (entry) =>
            dashboardPageContributionId(entry.pluginId, entry.page.id),
        normalize: (entry) =>
            Object.freeze({
                pluginId: entry.pluginId,
                page: normalizeDashboardPage(entry.page),
            }),
        compare: (left, right) =>
            left.pluginId.localeCompare(right.pluginId) ||
            (left.page.order ?? DEFAULT_ORDER) -
                (right.page.order ?? DEFAULT_ORDER),
    },
    'pages'
);
const v2PageBuckets =
    g.__or3DashboardV2PageBuckets ??
    (g.__or3DashboardV2PageBuckets = new Set<string>());
for (const unsubscribe of g.__or3DashboardRegistryKernelUnsubscribes ?? []) {
    unsubscribe();
}
g.__or3DashboardRegistryKernelUnsubscribes = [
    pluginV2Kernel.registry.subscribe(notifyDashboardRegistryChange),
    pageV2Kernel.registry.subscribe(notifyDashboardRegistryChange),
];

function useV2Surface(): boolean {
    return getContributionSurfaceSelection().isSelected('dashboard');
}

function useNavigationV2Surface(): boolean {
    return getContributionSurfaceSelection().isSelected(
        'dashboard-navigation'
    );
}

// Component resolution cache
const legacyPageComponentCache = new Map<string, Component>();
const v2PageComponentCache = new Map<string, Component>();

function getPageComponentCache(): Map<string, Component> {
    return useNavigationV2Surface()
        ? v2PageComponentCache
        : legacyPageComponentCache;
}

interface DashboardNavigationRuntime {
    state: DashboardNavigationState;
    resolvedComponent: ShallowRef<Component | null>;
    baseItems: ShallowRef<DashboardPlugin[]>;
    generation: number;
}

function deletePageCache(pluginId: string, pageId: string) {
    getPageComponentCache().delete(`${pluginId}:${pageId}`);
}

function deleteAllPluginPageCache(pluginId: string) {
    const cache = getPageComponentCache();
    for (const key of cache.keys()) {
        if (key.startsWith(pluginId + ':')) cache.delete(key);
    }
}

function createDashboardNavigationRuntime(): DashboardNavigationRuntime {
    return {
        state: reactive<DashboardNavigationState>({
            view: 'dashboard',
            activePluginId: null,
            activePageId: null,
            loadingPage: false,
            error: null,
        }),
        resolvedComponent: shallowRef<Component | null>(null),
        baseItems: shallowRef<DashboardPlugin[]>([]),
        generation: 0,
    };
}

const legacyNavigationRuntime: DashboardNavigationRuntime =
    g.__or3DashboardNavigationRuntime ||
    (g.__or3DashboardNavigationRuntime = createDashboardNavigationRuntime());
const v2NavigationRuntime: DashboardNavigationRuntime =
    g.__or3DashboardNavigationRuntimeV2 ??
    (g.__or3DashboardNavigationRuntimeV2 =
        createDashboardNavigationRuntime());

function getDashboardNavigationRuntime(): DashboardNavigationRuntime {
    return useNavigationV2Surface()
        ? v2NavigationRuntime
        : legacyNavigationRuntime;
}

function syncPages(pluginId: string) {
    const m = pageRegistry.get(pluginId);
    reactivePages[pluginId] = m ? Array.from(m.values()) : [];
    notifyDashboardRegistryChange();
}

function sync() {
    // Expose a shallow copy array so that consumer sorts don't mutate source
    reactiveList.items = Array.from(registry.values());
    notifyDashboardRegistryChange();
}

/** @internal Shared with focused dashboard policy helpers. */
export function getRegisteredDashboardPlugin(
    pluginId: string
): DashboardPlugin | undefined {
    return useV2Surface()
        ? pluginV2Kernel.registry.get(pluginId, undefined)
        : registry.get(pluginId);
}

function getDashboardPluginAccessPolicy(
    pluginId: string
): PluginGatePolicy | undefined {
    const fromRegistry = getRegisteredDashboardPlugin(pluginId)?.access;
    if (fromRegistry) return fromRegistry;
    return getDashboardNavigationRuntime().baseItems.value.find((item) => item.id === pluginId)
        ?.access;
}

function isDashboardPluginAllowed(plugin: DashboardPlugin): boolean {
    return getPluginGateDecision(plugin.pluginId ?? plugin.id, plugin.access)
        .allowed;
}

function isDashboardPageAllowed(pluginId: string, page: DashboardPluginPage): boolean {
    if (page.isAvailable && !page.isAvailable()) return false;
    const pluginPolicy = getDashboardPluginAccessPolicy(pluginId);
    const policy = mergePluginGatePolicy(pluginPolicy ?? {}, page.access ?? {});
    const ownerPluginId =
        getRegisteredDashboardPlugin(pluginId)?.pluginId ?? pluginId;
    return getPluginGateDecision(ownerPluginId, policy).allowed;
}

/**
 * Purpose:
 * Register a dashboard plugin for discovery and navigation.
 *
 * Behavior:
 * Adds or replaces the plugin entry and normalizes inline pages into the
 * page registry.
 *
 * Constraints:
 * - Plugin IDs must be unique
 * - Inline pages overwrite existing pages for the plugin
 *
 * Non-Goals:
 * - Rendering the plugin UI
 *
 * @example
 * ```ts
 * registerDashboardPlugin({
 *   id: 'my-plugin',
 *   icon: 'i-carbon-apps',
 *   label: 'My Plugin',
 *   pages: [
 *     {
 *       id: 'settings',
 *       title: 'Settings',
 *       component: () => import('~/components/MyPluginSettings.vue'),
 *     },
 *   ],
 * });
 * ```
 */
export function registerDashboardPlugin(plugin: DashboardPlugin): RegistrationHandle {
    const isDev =
        import.meta.dev ||
        (typeof process !== 'undefined' &&
            (process as { dev?: boolean }).dev === true);
    if (
        isDev &&
        (useV2Surface()
            ? pluginV2Kernel.registry.get(plugin.id, undefined) !== undefined
            : registry.has(plugin.id))
    ) {
        console.warn(
            `[dashboard] Overwriting existing plugin id "${plugin.id}"`
        );
    }
    if (useV2Surface()) {
        const handle = pluginV2Kernel.registry.registerLegacy({ value: plugin });
        if (plugin.pages) {
            unregisterDashboardPluginPage(plugin.id);
            for (const page of plugin.pages) {
                registerDashboardPluginPage(plugin.id, page);
            }
        }
        return {
            id: plugin.id,
            owner: handle.owner,
            get disposed() {
                return handle.disposed;
            },
            dispose() {
                if (!handle.dispose()) return false;
                unregisterDashboardPluginPage(plugin.id);
                deleteAllPluginPageCache(plugin.id);
                return true;
            },
        };
    }

    // Freeze to prevent external mutation; copy pages array so later mutations by caller don't leak in.
    const frozen = normalizeDashboardPlugin(plugin);
    const owner = Symbol(`dashboard:${plugin.id}`);
    ownedRegistry.set(plugin.id, { plugin: frozen, owner });
    registry.set(plugin.id, frozen);
    sync();
    // If inline pages provided, replace existing pages for that plugin in a single pass (avoid redundant sync cycles)
    if (plugin.pages) {
        unregisterDashboardPluginPage(plugin.id); // clear existing pages + cache
        for (const p of plugin.pages) registerDashboardPluginPage(plugin.id, p);
    }
    return createRegistrationHandle({
        id: plugin.id,
        owner,
        isCurrent: () => ownedRegistry.get(plugin.id)?.owner === owner,
        remove: () => {
            if (ownedRegistry.get(plugin.id)?.owner !== owner) return;
            ownedRegistry.delete(plugin.id);
            unregisterDashboardPlugin(plugin.id);
        },
    });
}

/**
 * Purpose:
 * Remove a dashboard plugin and its pages from the registry.
 *
 * Behavior:
 * Deletes the plugin entry and clears associated pages and caches.
 *
 * Constraints:
 * - No-op if the plugin ID is not registered
 *
 * Non-Goals:
 * - Unmounting active UI components
 *
 * @example
 * ```ts
 * unregisterDashboardPlugin('my-plugin');
 * ```
 */
export function unregisterDashboardPlugin(id: string) {
    if (useV2Surface()) pluginV2Kernel.registry.unregisterLegacy(id);
    else {
        ownedRegistry.delete(id);
        if (registry.delete(id)) sync();
    }
    unregisterDashboardPluginPage(id); // also clears pages + cache + reactivePages entry
    deleteAllPluginPageCache(id);
    // Using computed property access to safely delete from reactive object
    delete reactivePages[id];
}

/**
 * Purpose:
 * Access the reactive list of registered dashboard plugins.
 *
 * Behavior:
 * Returns a computed list sorted by the order field.
 *
 * Constraints:
 * - Sorting uses the default order constant when missing
 *
 * Non-Goals:
 * - Filtering by capability or visibility
 *
 * @example
 * ```ts
 * const plugins = useDashboardPlugins();
 * ```
 */
export function useDashboardPlugins(): ComputedRef<DashboardPlugin[]> {
    return computed(() => {
        const items: typeof reactiveList.items = useV2Surface()
            ? (pluginV2Kernel.items.value as typeof reactiveList.items)
            : reactiveList.items;
        return items
            .filter((plugin) => isDashboardPluginAllowed(plugin))
            .sort(
            (a, b) => (a.order ?? DEFAULT_ORDER) - (b.order ?? DEFAULT_ORDER)
            );
    });
}

/**
 * Purpose:
 * Inspect registered dashboard plugin IDs.
 *
 * Behavior:
 * Returns IDs in registration order.
 *
 * Constraints:
 * - Intended for debugging or diagnostics
 *
 * Non-Goals:
 * - Sorting by plugin order
 *
 * @example
 * ```ts
 * const ids = listRegisteredDashboardPluginIds();
 * ```
 */
export function listRegisteredDashboardPluginIds(): string[] {
    return useV2Surface()
        ? [...pluginV2Kernel.registry.listLegacyIds()]
        : Array.from(registry.keys());
}

// ----- Pages API -----

/**
 * Purpose:
 * Register a page for a dashboard plugin.
 *
 * Behavior:
 * Adds or replaces the page entry and updates the reactive pages list.
 *
 * Constraints:
 * - Page IDs must be unique per plugin
 * - Component instances are marked as raw to avoid reactivity costs
 *
 * Non-Goals:
 * - Loading or mounting the page component
 *
 * @example
 * ```ts
 * registerDashboardPluginPage('my-plugin', {
 *   id: 'overview',
 *   title: 'Overview',
 *   component: () => import('~/components/MyPluginOverview.vue'),
 * });
 * ```
 */
export function registerDashboardPluginPage(
    pluginId: string,
    page: DashboardPluginPage
) {
    deletePageCache(pluginId, page.id);
    if (useV2Surface()) {
        v2PageBuckets.add(pluginId);
        pageV2Kernel.registry.registerLegacy({
            value: { pluginId, page },
        });
        return;
    }
    let m = pageRegistry.get(pluginId);
    if (!m) {
        m = new Map();
        pageRegistry.set(pluginId, m);
    }
    const frozen = normalizeDashboardPage(page);
    m.set(page.id, frozen);
    syncPages(pluginId);
}

/**
 * Purpose:
 * Remove a page entry or all pages for a plugin.
 *
 * Behavior:
 * Deletes the page entry and clears cached component instances.
 *
 * Constraints:
 * - No-op if the plugin or page is missing
 *
 * Non-Goals:
 * - Unmounting active page components
 *
 * @example
 * ```ts
 * unregisterDashboardPluginPage('my-plugin', 'overview');
 * ```
 */
export function unregisterDashboardPluginPage(
    pluginId: string,
    pageId?: string
) {
    if (useV2Surface()) {
        if (pageId) {
            if (!v2PageBuckets.has(pluginId)) return;
            const removed = pageV2Kernel.registry.unregisterLegacy(
                dashboardPageContributionId(pluginId, pageId)
            );
            if (!removed) pageV2Kernel.registry.publishLegacyProjection();
            deletePageCache(pluginId, pageId);
        } else {
            if (!v2PageBuckets.delete(pluginId)) return;
            const ids: string[] = [];
            for (const entry of pageV2Kernel.items.value) {
                if (entry.pluginId !== pluginId) continue;
                ids.push(
                    dashboardPageContributionId(pluginId, entry.page.id)
                );
                deletePageCache(pluginId, entry.page.id);
            }
            const removed = pageV2Kernel.registry.unregisterLegacyBatch(ids);
            // V1 deletes and then reinitializes its reactive plugin-page bucket.
            pageV2Kernel.registry.publishLegacyProjection();
            if (!removed) pageV2Kernel.registry.publishLegacyProjection();
            deleteAllPluginPageCache(pluginId);
        }
        return;
    }
    const m = pageRegistry.get(pluginId);
    if (!m) return;
    if (pageId) {
        m.delete(pageId);
        deletePageCache(pluginId, pageId);
    } else {
        // remove all pages + their cache entries
        for (const id of m.keys()) deletePageCache(pluginId, id);
        pageRegistry.delete(pluginId);
        deleteAllPluginPageCache(pluginId);
    }
    if (!pageId) {
        delete reactivePages[pluginId];
    }
    syncPages(pluginId);
}

/**
 * Purpose:
 * Access the reactive list of pages for a selected plugin.
 *
 * Behavior:
 * Returns a computed, sorted array for the current plugin ID.
 *
 * Constraints:
 * - Returns an empty list when the plugin ID is missing
 *
 * Non-Goals:
 * - Page access control
 *
 * @example
 * ```ts
 * const pages = useDashboardPluginPages(() => activePluginId.value);
 * ```
 */
export function useDashboardPluginPages(pluginId: () => string | undefined) {
    return computed(() => {
        const id = pluginId();
        if (!id) return [] as DashboardPluginPage[];
        const list = useV2Surface()
            ? pageV2Kernel.items.value
                  .filter((entry) => entry.pluginId === id)
                  .map((entry) => entry.page)
            : reactivePages[id] || [];
        return [...list]
            .filter((page) => isDashboardPageAllowed(id, page))
            .sort((a, b) => (a.order ?? DEFAULT_ORDER) - (b.order ?? DEFAULT_ORDER));
    });
}

/**
 * Purpose:
 * Retrieve a sorted list of pages for a plugin.
 *
 * Behavior:
 * Returns a new array sorted by the order field.
 *
 * Constraints:
 * - Only includes pages currently registered
 *
 * Non-Goals:
 * - Resolving page components
 *
 * @example
 * ```ts
 * const pages = listDashboardPluginPages('my-plugin');
 * ```
 */
export function listDashboardPluginPages(
    pluginId: string
): DashboardPluginPage[] {
    const list = useV2Surface()
        ? pageV2Kernel.items.value
              .filter((entry) => entry.pluginId === pluginId)
              .map((entry) => entry.page)
        : reactivePages[pluginId] || [];
    return [...list]
        .filter((page) => isDashboardPageAllowed(pluginId, page))
        .sort((a, b) => (a.order ?? DEFAULT_ORDER) - (b.order ?? DEFAULT_ORDER));
}

/**
 * Purpose:
 * Find a page definition for a specific plugin.
 *
 * Behavior:
 * Returns the page entry if it exists in the registry.
 *
 * Constraints:
 * - Returns undefined when missing
 *
 * Non-Goals:
 * - Component resolution
 *
 * @example
 * ```ts
 * const page = getDashboardPluginPage('my-plugin', 'overview');
 * ```
 */
export function getDashboardPluginPage(
    pluginId: string,
    pageId: string
): DashboardPluginPage | undefined {
    const page = useV2Surface()
        ? pageV2Kernel.registry.get(
              dashboardPageContributionId(pluginId, pageId),
              undefined
          )?.page
        : pageRegistry.get(pluginId)?.get(pageId);
    if (!page) return undefined;
    return isDashboardPageAllowed(pluginId, page) ? page : undefined;
}

type AsyncComponentLoader = () => Promise<{ default?: Component } | Component>;

function isAsyncLoader(comp: unknown): comp is AsyncComponentLoader {
    if (typeof comp !== 'function') return false;
    // Async factory = 0-arity function without Vue component internals
    // Check for __vccOpts (Vite HMR marker) and length === 0 (factory pattern)
    const fn = comp as Function & { __vccOpts?: unknown; render?: unknown; setup?: unknown };
    return fn.length === 0 && !fn.__vccOpts && !fn.render && !fn.setup;
}

/**
 * Purpose:
 * Resolve and cache the Vue component for a dashboard page.
 *
 * Behavior:
 * Loads async factories, normalizes results, and caches by plugin and page ID.
 *
 * Constraints:
 * - Returns undefined when the page is missing
 * - Async loaders must return a Vue component or default export
 *
 * Non-Goals:
 * - Rendering or mounting the component
 *
 * @example
 * ```ts
 * const component = await resolveDashboardPluginPageComponent(
 *   'my-plugin',
 *   'overview',
 * );
 * ```
 */
export async function resolveDashboardPluginPageComponent(
    pluginId: string,
    pageId: string
): Promise<Component | undefined> {
    const key = `${pluginId}:${pageId}`;
    const pageComponentCache = getPageComponentCache();
    const page = getDashboardPluginPage(pluginId, pageId);
    if (!page) return;
    if (pageComponentCache.has(key)) return pageComponentCache.get(key);
    let comp: Component | AsyncComponentLoader = page.component;
    if (isReactive(comp)) {
        comp = toRaw(comp);
    }
    if (isAsyncLoader(comp)) {
        const loaded = await loadNavigationCode(comp, () =>
            getDashboardPluginPage(pluginId, pageId) === page);
        if (getDashboardPluginPage(pluginId, pageId) !== page) return;
        // Handle both { default: Component } and direct Component returns
        comp = (typeof loaded === 'object' && 'default' in loaded ? loaded.default : loaded) as Component;
        const isDev =
            import.meta.dev ||
            (typeof process !== 'undefined' &&
                (process as { dev?: boolean }).dev === true);
        if (isDev && typeof comp !== 'object') {
             
            console.warn(
                `[dashboard] Async page loader for ${pluginId}:${pageId} returned non-component`,
                comp
            );
        }
    }
    if (isReactive(comp)) {
        comp = toRaw(comp);
    }
    if (typeof comp === 'object') {
        comp = markRaw(comp);
    }
    pageComponentCache.set(key, comp);
    return comp;
}

interface DashboardNavigationController {
    state: DeepReadonly<DashboardNavigationState>;
    resolvedPageComponent: DeepReadonly<ShallowRef<Component | null>>;
    dashboardItems: ComputedRef<DashboardPlugin[]>;
    landingPages: ComputedRef<DashboardPluginPage[]>;
    headerPluginLabel: ComputedRef<string>;
    activePageTitle: ComputedRef<string>;
    openPlugin: (pluginId: string) => Promise<DashboardNavigationResult>;
    openPage: (
        pluginId: string,
        pageId: string
    ) => Promise<DashboardNavigationResult>;
    goBack: () => void;
    reset: () => void;
}

/** Manage dashboard landing/page navigation and async component ownership. */
export function useDashboardNavigation(
    options: UseDashboardNavigationOptions = {}
): DashboardNavigationController {
    const navigationRuntime = getDashboardNavigationRuntime();
    if (options.baseItems !== undefined) {
        navigationRuntime.baseItems.value = [...options.baseItems];
    }
    // navigationRuntime.baseItems.value is always initialized, no else needed

    const state = navigationRuntime.state;
    const resolved = navigationRuntime.resolvedComponent;
    const registered = useDashboardPlugins();

    const dashboardItems = computed(() => {
        const map = new Map<string, DashboardPlugin>();
        for (const item of navigationRuntime.baseItems.value) {
            if (!isDashboardPluginAllowed(item)) continue;
            map.set(item.id, item);
        }
        for (const plugin of registered.value) {
            map.set(plugin.id, plugin);
        }
        return Array.from(map.values()).sort(
            (a, b) => (a.order ?? DEFAULT_ORDER) - (b.order ?? DEFAULT_ORDER)
        );
    });

    const landingPages = computed(() => {
        const pluginId = state.activePluginId;
        if (!pluginId) return [] as DashboardPluginPage[];
        return listDashboardPluginPages(pluginId);
    });

    const headerPluginLabel = computed(() => {
        if (!state.activePluginId) return 'Dashboard';
        const match = dashboardItems.value.find(
            (item) => item.id === state.activePluginId
        );
        return match?.label ?? state.activePluginId;
    });

    const activePageTitle = computed(() => {
        if (!state.activePluginId || !state.activePageId) return '';
        const page = listDashboardPluginPages(state.activePluginId).find(
            (entry) => entry.id === state.activePageId
        );
        return page?.title ?? state.activePageId;
    });

    const clearError = () => {
        state.error = null;
    };

    const setError = (
        error: DashboardNavigationError
    ): DashboardNavigationResult => {
        state.error = error;
        return { ok: false, error };
    };

    const ensurePlugin = (pluginId: string) =>
        dashboardItems.value.find((item) => item.id === pluginId);

    const openPlugin = async (
        pluginId: string
    ): Promise<DashboardNavigationResult> => {
        const generation = ++navigationRuntime.generation;
        clearError();
        const plugin = ensurePlugin(pluginId);
        if (!plugin) {
            state.view = 'dashboard';
            state.activePluginId = null;
            state.activePageId = null;
            resolved.value = null;
            state.loadingPage = false;
            return setError({
                code: 'missing-plugin',
                pluginId,
                message: `Dashboard plugin "${pluginId}" was not found`,
            });
        }

        const pages = listDashboardPluginPages(pluginId);
        if (pages.length === 1) {
            return openPage(pluginId, pages[0]!.id);
        }

        if (!pages.length) {
            state.loadingPage = true;
            try {
                await plugin.handler?.({ id: pluginId });
                if (generation !== navigationRuntime.generation) {
                    return { ok: true };
                }
                state.loadingPage = false;
                state.activePluginId = pluginId;
                state.activePageId = null;
                resolved.value = null;
                state.view = 'dashboard';
                return { ok: true };
            } catch (cause) {
                if (generation !== navigationRuntime.generation) {
                    return { ok: true };
                }
                state.view = 'dashboard';
                state.activePluginId = null;
                state.activePageId = null;
                state.loadingPage = false;
                resolved.value = null;
                return setError({
                    code: 'handler-error',
                    pluginId,
                    message: `Dashboard plugin "${pluginId}" handler failed`,
                    cause,
                });
            }
        }

        state.activePluginId = pluginId;
        state.activePageId = null;
        state.loadingPage = false;
        resolved.value = null;
        state.view = 'page';
        return { ok: true };
    };

    const openPage = async (
        pluginId: string,
        pageId: string
    ): Promise<DashboardNavigationResult> => {
        const generation = ++navigationRuntime.generation;
        clearError();
        const plugin = ensurePlugin(pluginId);
        if (!plugin) {
            state.view = 'dashboard';
            state.activePluginId = null;
            state.activePageId = null;
            resolved.value = null;
            state.loadingPage = false;
            return setError({
                code: 'missing-plugin',
                pluginId,
                pageId,
                message: `Dashboard plugin "${pluginId}" was not found`,
            });
        }

        const page = getDashboardPluginPage(pluginId, pageId);
        if (!page) {
            state.loadingPage = false;
            if (state.view === 'dashboard') {
                state.view = 'page';
                state.activePluginId = pluginId;
            }
            return setError({
                code: 'missing-page',
                pluginId,
                pageId,
                message: `Dashboard page "${pageId}" was not found for plugin "${pluginId}"`,
            });
        }

        // Keep the visible page or landing list until the new view can render.
        state.loadingPage = true;
        try {
            const component = await resolveDashboardPluginPageComponent(
                pluginId,
                pageId
            );
            if (generation !== navigationRuntime.generation) {
                return { ok: true };
            }
            state.loadingPage = false;
            if (!component || getDashboardPluginPage(pluginId, pageId) !== page) {
                return setError({
                    code: 'resolve-error',
                    pluginId,
                    pageId,
                    message: `Dashboard page "${pageId}" failed to load`,
                });
            }
            state.view = 'page';
            state.activePluginId = pluginId;
            state.activePageId = pageId;
            resolved.value = component;
            return { ok: true };
        } catch (cause) {
            if (generation !== navigationRuntime.generation) {
                return { ok: true };
            }
            state.loadingPage = false;
            return setError({
                code: 'resolve-error',
                pluginId,
                pageId,
                message: `Dashboard page "${pageId}" failed to load`,
                cause,
            });
        }
    };

    const goBack = () => {
        navigationRuntime.generation++;
        clearError();
        state.loadingPage = false;
        if (state.view === 'dashboard') return;
        const pluginId = state.activePluginId;
        if (!pluginId) {
            reset();
            return;
        }

        if (state.activePageId) {
            const pages = listDashboardPluginPages(pluginId);
            state.activePageId = null;
            resolved.value = null;
            if (pages.length <= 1) {
                reset();
            }
            return;
        }

        reset();
    };

    function reset() {
        navigationRuntime.generation++;
        state.view = 'dashboard';
        state.activePluginId = null;
        state.activePageId = null;
        state.loadingPage = false;
        resolved.value = null;
        state.error = null;
    }

    return {
        state: readonly(state),
        resolvedPageComponent: readonly(resolved),
        dashboardItems,
        landingPages,
        headerPluginLabel,
        activePageTitle,
        openPlugin,
        openPage,
        goBack,
        reset,
    };
}
