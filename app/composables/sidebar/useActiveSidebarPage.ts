/**
 * @module app/composables/sidebar/useActiveSidebarPage
 *
 * Purpose:
 * Centralizes active sidebar page state with persistence and lifecycle-safe updates.
 *
 * Responsibilities:
 * - Tracks the active sidebar page ID across components
 * - Persists selection in local storage
 * - Executes activation and deactivation hooks
 *
 * Non-responsibilities:
 * - Does not render sidebar UI
 * - Does not register pages; use `useSidebarPages` for registration
 */
import { computed, ref, watch, onMounted, onUnmounted } from 'vue';
import { useLocalStorage } from '@vueuse/core';
import { useSidebarPages } from './useSidebarPages';
import { LIBRARY_PAGE_ID } from './useRailLayout';
import type {
    RegisteredSidebarPage,
    SidebarActivateContext,
} from './useSidebarPages';
import { useHooks } from '~/core/hooks/useHooks';
import type { UseMultiPaneApi } from '~/composables/core/useMultiPane';
import type { PanePluginApi } from '~/plugins/pane-plugin-api.client';
import {
    projectProfileItems,
    resolvedWorkspaceProfile,
    workspaceProfileDefaultPage,
} from '~/core/workspace-profiles/projection';
import { isMobile } from '~/state/global';
import { getGlobalSidebarLayoutApi } from '~/utils/sidebarLayoutApi';

/**
 * Default page ID used when no specific page is requested or available.
 */
const DEFAULT_PAGE_ID = 'sidebar-home';

/**
 * Local storage key for persisting the active page across sessions.
 */
const STORAGE_KEY = 'or3-active-sidebar-page';

// Use VueUse's useLocalStorage for persistent active page
const storedActivePageId = useLocalStorage<string>(STORAGE_KEY, DEFAULT_PAGE_ID);

// Global singleton state (similar to useSidebarPages registry pattern)
interface ActiveSidebarPageState {
    activePageId: ReturnType<typeof ref<string>>;
    previousPageId: ReturnType<typeof ref<string | null>>;
    initialRequestedPageId: string | null;
    isInitialized: boolean;
    activationGeneration: number;
    explicitSelection: boolean;
}

const g = globalThis as {
    __or3ActiveSidebarPageState?: ActiveSidebarPageState;
};

/**
 * Initialize global singleton state once for the entire application.
 *
 * Ensures consistent state across all component instances.
 */
function createActiveSidebarPageState(): ActiveSidebarPageState {
    const storedId = storedActivePageId.value;
    const initialRequestedPageId =
        storedId && storedId !== DEFAULT_PAGE_ID ? storedId : null;

    return {
        activePageId: ref<string>(
            initialRequestedPageId
                ? DEFAULT_PAGE_ID
                : storedId || DEFAULT_PAGE_ID
        ),
        previousPageId: ref<string | null>(null),
        initialRequestedPageId,
        isInitialized: false, // Track if we've run the mount logic
        activationGeneration: 0,
        explicitSelection: false,
    };
}

if (!g.__or3ActiveSidebarPageState) {
    g.__or3ActiveSidebarPageState = createActiveSidebarPageState();
}

export function __resetActiveSidebarPageForTests(): void {
    storedActivePageId.value = DEFAULT_PAGE_ID;
    g.__or3ActiveSidebarPageState = createActiveSidebarPageState();
}

const { listSidebarPages } = useSidebarPages();

const libraryDestinations = computed(() =>
    projectProfileItems('navigation', listSidebarPages.value).filter((page) => page.pluginId || page.id === LIBRARY_PAGE_ID)
);

export const pluginLibraryAvailable = computed(() =>
    libraryDestinations.value.some((page) => page.id === LIBRARY_PAGE_ID)
);

/** Plugin destinations available in the current workspace, regardless of pinning. */
export const sidebarPluginPages = computed(() => libraryDestinations.value.filter((page) => page.pluginId));

function profileSidebarPageIds() {
    const profile = resolvedWorkspaceProfile.value;
    const navigation = isMobile.value
        ? profile.mobile.bottomNavigation
        : profile.navigation.items;
    // More can open the library even when a mobile profile lists only core pages.
    const ids = [...new Set([...navigation, ...libraryDestinations.value.map((page) => page.id)])];
    // Projects is an inline Home destination, not a rail/bottom-navigation item.
    if (ids.includes(DEFAULT_PAGE_ID)) {
        for (const id of ['sidebar-projects-home', 'sidebar-agents']) {
            if (!profile.navigation.hidden.includes(id) && !ids.includes(id)) ids.push(id);
        }
    }
    return ids;
}

/** Activate a sidebar page from a host callback without creating component watchers. */
export async function setActiveSidebarPage(id: string): Promise<boolean> {
    return activateSidebarPage(id, true);
}

async function activateSidebarPage(id: string, explicit = false): Promise<boolean> {
    const { getSidebarPage } = useSidebarPages();
    const hooks = useHooks();
    const state = g.__or3ActiveSidebarPageState!;
    const activePageId = state.activePageId;
    const previousPageId = state.previousPageId;
    const activeProfilePageIds = profileSidebarPageIds;
    const activeProfileDefaultPage = () => workspaceProfileDefaultPage(isMobile.value);

    if (!process.client) return false;
    if (explicit) state.explicitSelection = true;
    // Page-owned guards/hooks may await. Only the newest request may publish
    // selection, persistence, or rollback after those hooks finish.
    const generation = state.activationGeneration + 1;
    state.activationGeneration = generation;
    const isCurrent = () => g.__or3ActiveSidebarPageState === state &&
        state.activationGeneration === generation;
    const nextPage =
        (activeProfilePageIds().includes(id) ? getSidebarPage(id) : undefined) ||
        getSidebarPage(activeProfileDefaultPage()) ||
        getSidebarPage(DEFAULT_PAGE_ID);
    if (!nextPage) {
        if (import.meta.dev) {
            console.warn(`[useActiveSidebarPage] Unknown page id: ${id}, falling back to default`);
        }
        await hooks.doAction('ui.sidebar.page:action:load-error', {
            pageId: id,
            error: new Error(`Unknown page id: ${id}`),
        });
        return false;
    }

    const currentPageId = activePageId.value ?? DEFAULT_PAGE_ID;
    const currentPage = getSidebarPage(currentPageId);
    const previousPageIdSnapshot = activePageId.value;
    const ctx: SidebarActivateContext = {
        isCurrent: () => isCurrent() && getSidebarPage(nextPage.id) === nextPage,
        page: nextPage,
        previousPage: currentPage || null,
        isCollapsed: false,
        multiPane: null as unknown as UseMultiPaneApi,
        panePluginApi: null as unknown as PanePluginApi,
    };

    try {
        if (nextPage.canActivate) {
            try {
                const admission = await Promise.resolve(nextPage.canActivate(ctx));
                if (!ctx.isCurrent()) return false;
                if (admission === 'handled') return true;
                if (!admission) return false;
            } catch (guardError) {
                if (!isCurrent()) return false;
                console.error(`[useActiveSidebarPage] canActivate hook failed for ${id}:`, guardError);
                await hooks.doAction('ui.sidebar.page:action:load-error', {
                    pageId: id, error: guardError, phase: 'canActivate',
                });
                return false;
            }
        }
        if (currentPage?.onDeactivate) {
            try {
                await Promise.resolve(currentPage.onDeactivate(ctx));
            } catch (deactivateError) {
                if (!isCurrent()) return false;
                console.error(`[useActiveSidebarPage] onDeactivate hook failed for ${currentPage.id}:`, deactivateError);
                await hooks.doAction('ui.sidebar.page:action:load-error', {
                    pageId: currentPage.id, error: deactivateError, phase: 'onDeactivate',
                });
            }
        }
        if (!ctx.isCurrent()) return false;
        previousPageId.value = activePageId.value;
        activePageId.value = nextPage.id;
        if (nextPage.onActivate) {
            try {
                await Promise.resolve(nextPage.onActivate(ctx));
                if (!isCurrent()) return false;
                if (getSidebarPage(nextPage.id) !== nextPage) {
                    activePageId.value = previousPageIdSnapshot;
                    return false;
                }
            } catch (activateError) {
                if (!isCurrent()) return false;
                console.error(`[useActiveSidebarPage] onActivate hook failed for ${id}:`, activateError);
                activePageId.value = previousPageIdSnapshot;
                await hooks.doAction('ui.sidebar.page:action:load-error', {
                    pageId: id, error: activateError, phase: 'onActivate',
                });
                return false;
            }
        }
        storedActivePageId.value = nextPage.id;
        await hooks.doAction('ui.sidebar.page:action:open', { id: nextPage.id, page: nextPage });
        return isCurrent();
    } catch (error) {
        if (!isCurrent()) return false;
        console.error('[useActiveSidebarPage] Unexpected error during page activation:', error);
        activePageId.value = previousPageIdSnapshot;
        await hooks.doAction('ui.sidebar.page:action:load-error', {
            pageId: id, error, phase: 'general',
        });
        return false;
    }
}

export function currentSidebarPageId() {
    return g.__or3ActiveSidebarPageState?.activePageId.value;
}

/** Launch a plugin from the library or search with the appropriate sidebar state. */
export async function openSidebarPlugin(pageId: string): Promise<boolean> {
    if (!sidebarPluginPages.value.some((page) => page.id === pageId)) return false;
    if (!await setActiveSidebarPage(pageId)) return false;

    const sidebar = getGlobalSidebarLayoutApi();
    if (g.__or3ActiveSidebarPageState?.activePageId.value === pageId) sidebar?.expand();
    else sidebar?.closeSidebarIfMobile();
    return true;
}

/**
 * `useActiveSidebarPage`
 *
 * Purpose:
 * Exposes reactive active page state and safe transition helpers.
 *
 * Behavior:
 * Maintains a global singleton store, persists selections, and runs activation
 * hooks through the shared hooks system.
 *
 * Constraints:
 * - Must run in a client environment to mutate state
 * - Activation uses the registered page definitions from `useSidebarPages`
 *
 * Non-Goals:
 * - Does not synchronize state to the server
 * - Does not enforce UI routing or rendering decisions
 */
export function useActiveSidebarPage() {
    const { getSidebarPage, listSidebarPages } = useSidebarPages();
    const hooks = useHooks();

    // Get global singleton state
    const state = g.__or3ActiveSidebarPageState!;
    const activePageId = state.activePageId;
    const previousPageId = state.previousPageId;
    const initialRequestedPageId = state.initialRequestedPageId;
    const activeProfilePageIds = profileSidebarPageIds;
    const activeProfileDefaultPage = () =>
        workspaceProfileDefaultPage(isMobile.value);

    // Computed for the active page definition
    const activePageDef = computed<RegisteredSidebarPage | null>(() => {
        const pageId = activePageId.value ?? DEFAULT_PAGE_ID;
        return (
            getSidebarPage(pageId) || getSidebarPage(DEFAULT_PAGE_ID) || null
        );
    });

    /**
     * Set the active sidebar page with comprehensive hook execution and error handling.
     *
     * Executes activation guards, deactivation hooks, and activation hooks in sequence.
     * Handles errors gracefully with state rollback and proper error reporting.
     *
     * @param id - The ID of the page to activate.
     * @returns True if activation succeeded, false if it failed or was blocked.
     */
    const setActivePage = setActiveSidebarPage;

    /**
     * Reset to the default page (sidebar-home).
     *
     * Provides a simple way to return to the home page.
     *
     * @returns True if reset succeeded, false if it failed.
     */
    async function resetToDefault(): Promise<boolean> {
        return await setActivePage(activeProfileDefaultPage());
    }

    /**
     * Watch for page changes and validate they exist in the registry.
     *
     * Automatically resets to default page if the active page becomes unavailable.
     */
    watch(activePageId, (newId) => {
        const pageId = newId ?? DEFAULT_PAGE_ID;
        const page = getSidebarPage(pageId);
        if (!page && pageId !== DEFAULT_PAGE_ID) {
            console.warn(
                `[useActiveSidebarPage] Active page ${pageId} not found, resetting to default`
            );
            void activateSidebarPage(activeProfileDefaultPage());
        }
    });

    const stopProfileVisibilityWatch = watch(
        () => ({
            profileId: resolvedWorkspaceProfile.value.id,
            pageIds: activeProfilePageIds().join('|'),
            defaultPageId: activeProfileDefaultPage(),
            mobile: isMobile.value,
        }),
        (projection, previousProjection) => {
            const current = activePageId.value ?? DEFAULT_PAGE_ID;
            const available = projection.pageIds
                ? projection.pageIds.split('|')
                : [];
            const followedPreviousDefault =
                projection.mobile &&
                projection.defaultPageId !==
                    previousProjection.defaultPageId &&
                current === previousProjection.defaultPageId;
            if (!available.includes(current) || followedPreviousDefault) {
                void activateSidebarPage(projection.defaultPageId);
            }
        }
    );
    onUnmounted(stopProfileVisibilityWatch);

    // Only run initialization logic once globally
    /**
     * Initialize the composable by attempting to restore the previously active page.
     *
     * Watches for page registration if the requested page isn't immediately available.
     * Ensures proper cleanup on component unmount.
     */
    onMounted(() => {
        if (state.isInitialized) return;
        state.isInitialized = true;
        const requestedPageId =
            initialRequestedPageId ?? activeProfileDefaultPage();

        if (
            activePageId.value === requestedPageId &&
            getSidebarPage(requestedPageId)
        ) {
            return;
        }

        const attemptActivation = async () => {
            // A late registration must not supersede a selection made since startup.
            if (!state.explicitSelection) await activateSidebarPage(requestedPageId);
        };

        if (getSidebarPage(requestedPageId)) {
            void attemptActivation();
            return;
        }

        let stopWatch: (() => void) | null = null;

        stopWatch = watch(
            () => listSidebarPages.value.map((page) => page.id),
            (ids) => {
                if (ids.includes(requestedPageId)) {
                    void attemptActivation();
                    stopWatch?.();
                    stopWatch = null;
                }
            },
            { immediate: true }
        );

        // Add cleanup on unmount
        onUnmounted(() => {
            if (stopWatch) {
                stopWatch();
                stopWatch = null;
            }
        });
    });

    return {
        /** Reactive ID of the currently active page */
        activePageId: computed(() => activePageId.value),
        /** Reactive definition of the currently active page */
        activePageDef,
        /** Function to set the active page with hook execution */
        setActivePage,
        /** Function to reset to the default page */
        resetToDefault,
    };
}
