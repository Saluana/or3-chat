import { agentShortcuts, AGENT_SHORTCUTS } from './agentShortcuts';
import { getPaletteHostContext } from '~/utils/search/palette-host-context';
export { getPaletteHostContext, setPaletteHostContext } from '~/utils/search/palette-host-context';
/**
 * Global command palette state controller.
 *
 * Owns overlay visibility, the flattened active-result index, preview
 * hydration, and action dispatch. State is module-scoped so the shortcut,
 * sidebar affordances, and the overlay all address one palette instance.
 */
import {
    computed,
    ref,
    shallowRef,
    watch,
    type ComputedRef,
    type Ref,
} from 'vue';
import { ensureDeferredBootGroup } from '~/utils/deferred-boot';
import { getWorkspaceGeneration } from '~/db/client';
import { executePaletteAction } from '~/core/search/command-palette/action-executor';
import type {
    PaletteCoordinator,
    PaletteCoordinatorSnapshot,
} from '~/core/search/command-palette/coordinator';
import { bindPaletteLifecycle } from '~/core/search/command-palette/lifecycle';
import { parsePaletteQuery } from '~/core/search/command-palette/parse-query';
import { PALETTE_MAX_TOTAL } from '~/core/search/command-palette/types';
import { loadCommandPaletteSearchModule } from '~/core/search/command-palette/prewarm';
import {
    listPaletteCategories,
    listPaletteSources,
} from '~/core/search/command-palette/registry';
import type {
    PaletteAction,
    PaletteCategory,
    PalettePreview,
    PaletteHostContext,
    PaletteResult,
    PaletteSourceStatus,
} from '~/core/search/command-palette/types';

export interface PaletteResultGroup {
    categoryId: string;
    label: string;
    icon?: string;
    results: PaletteResult[];
}

export interface CommandPaletteController {
    isOpen: Readonly<Ref<boolean>>;
    query: Ref<string>;
    loading: Readonly<Ref<boolean>>;
    groups: ComputedRef<PaletteResultGroup[]>;
    flatResults: ComputedRef<PaletteResult[]>;
    activeKey: Readonly<Ref<string | null>>;
    activeResult: ComputedRef<PaletteResult | null>;
    activeCategoryId: ComputedRef<string | undefined>;
    statuses: ComputedRef<PaletteSourceStatus[]>;
    failedStatuses: ComputedRef<PaletteSourceStatus[]>;
    sourceLabels: ComputedRef<Record<string, string>>;
    categories: ComputedRef<PaletteCategory[]>;
    preview: Readonly<Ref<PalettePreview | null>>;
    previewLoading: Readonly<Ref<boolean>>;
    /** The result whose preview is displayed; lags activeResult while the next loads. */
    previewResult: ComputedRef<PaletteResult | null>;
    /** True while the previous preview stays shown for a newer selection. */
    previewStale: ComputedRef<boolean>;
    actionTrayOpen: Readonly<Ref<boolean>>;
    secondaryActions: ComputedRef<readonly PaletteAction[]>;
    announcement: Readonly<Ref<string>>;
    errorMessage: Readonly<Ref<string | null>>;
    focusToken: Readonly<Ref<number>>;
    open(): void;
    close(): void;
    /** Clear the closed palette's query once its leave transition ends. */
    resetAfterClose(): void;
    toggle(): void;
    setActive(key: string): void;
    activateByPointer(key: string, previewOnly?: boolean): Promise<void>;
    hoverActive(key: string): void;
    releaseHoverLock(): void;
    moveActive(delta: number): void;
    runPrimary(): Promise<void>;
    runAction(
        action: PaletteAction,
        sourceId?: string,
        expectedPluginGeneration?: number
    ): Promise<void>;
    openActionTray(includePrimary?: boolean): boolean;
    closeActionTray(): void;
    setCategoryFilter(categoryId: string | null): void;
    retrySource(sourceId: string): Promise<void>;
    announce(message: string): void;
    warm(): Promise<void>;
    getCoordinator(): PaletteCoordinator | null;
}

const isOpen = ref(false);
const query = ref('');
const loading = ref(false);
const results = shallowRef<PaletteResult[]>([]);
const statuses = shallowRef<PaletteSourceStatus[]>([]);
const parsedCategoryId = ref<string | undefined>(undefined);
const activeKey = ref<string | null>(null);
const preview = shallowRef<PalettePreview | null>(null);
// The result the displayed preview belongs to. While the next preview loads,
// the previous pair stays on screen (marked stale) instead of blanking.
const previewResult = shallowRef<PaletteResult | null>(null);
const previewLoading = ref(false);
const actionTrayOpen = ref(false);
const announcement = ref('');
const errorMessage = ref<string | null>(null);
const focusToken = ref(0);
// Keyboard selection wins until the pointer moves again. A clicked selection
// stays locked until the user explicitly clicks another row, so merely moving
// the cursor cannot replace the preview they chose to inspect.
const hoverLock = ref<'keyboard' | 'pointer' | null>('keyboard');
const pointerArmedKey = ref<string | null>(null);
const COORDINATOR_IDLE_DISPOSE_MS = 2 * 60 * 1000;

let pendingActions = new Set<string>();
let coordinator: PaletteCoordinator | null = null;
let coordinatorPromise: Promise<PaletteCoordinator> | null = null;
let coordinatorIdleTimer: ReturnType<typeof setTimeout> | null = null;
let coordinatorLoadGeneration = 0;
let unsubscribeSnapshot: (() => void) | null = null;
let unbindLifecycle: (() => void) | null = null;
let previousFocus: HTMLElement | null = null;
let previewGeneration = 0;
let previewCleanup: (() => void) | null = null;
let previewAbort: AbortController | null = null;
let previewScope: number | null = null;
let stalePreviewTimer: ReturnType<typeof setTimeout> | null = null;
// A slow preview stops holding the previous one after this, so the pane then
// shows the selected result with its loading state.
const STALE_PREVIEW_HOLD_MS = 250;

export async function ensurePaletteHostContext(): Promise<PaletteHostContext | null> {
    if (!getPaletteHostContext()) {
        await ensureDeferredBootGroup('palette');
    }
    return getPaletteHostContext();
}

function cancelCoordinatorIdleDispose(): void {
    if (!coordinatorIdleTimer) return;
    clearTimeout(coordinatorIdleTimer);
    coordinatorIdleTimer = null;
}

function scheduleCoordinatorIdleDispose(): void {
    cancelCoordinatorIdleDispose();
    coordinatorIdleTimer = setTimeout(() => {
        coordinatorIdleTimer = null;
        if (!isOpen.value) disposeCommandPalette();
    }, COORDINATOR_IDLE_DISPOSE_MS);
}

let settledQuery = '';

function applySnapshot(snapshot: PaletteCoordinatorSnapshot): void {
    const previousActive = activeResult.value;
    // Keep the last list and preview painted during the debounce. Workspace
    // invalidation emits a settled empty snapshot, which clears both immediately.
    if (!snapshot.loading || snapshot.results.length) results.value = snapshot.results;
    statuses.value = snapshot.statuses;
    parsedCategoryId.value = snapshot.categoryId;
    loading.value = snapshot.loading;
    if (
        pointerArmedKey.value &&
        !flatResults.value.some((result) => result.key === pointerArmedKey.value)
    ) {
        pointerArmedKey.value = null;
        if (hoverLock.value === 'pointer') hoverLock.value = 'keyboard';
    }
    const queryChanged = !snapshot.loading && settledQuery !== snapshot.query;
    if (!snapshot.loading) settledQuery = snapshot.query;
    reconcileActiveKey(queryChanged);
    if (isOpen.value && previousActive?.key === activeResult.value?.key
        && previousActive !== activeResult.value) {
        void hydrateActivePreview();
    }
}

async function ensureCoordinator(): Promise<PaletteCoordinator> {
    cancelCoordinatorIdleDispose();
    if (coordinator) return coordinator;
    if (!coordinatorPromise) {
        const loadGeneration = coordinatorLoadGeneration;
        coordinatorPromise = (async () => {
            const module = await loadCommandPaletteSearchModule();
            const created = module.createPaletteCoordinator({
                canOpenNewPane: () => getPaletteHostContext()?.canOpenNewPane() ?? false,
            });
            if (loadGeneration !== coordinatorLoadGeneration) {
                created.dispose();
                return created;
            }
            coordinator = created;
            unsubscribeSnapshot = created.subscribe(applySnapshot);
            try {
                unbindLifecycle = bindPaletteLifecycle(created);
            } catch {
                // Hook engine unavailable (e.g. tests); incremental updates are optional.
            }
            void created.ensureWarm();
            return created;
        })();
    }
    const pending = coordinatorPromise;
    try {
        return await pending;
    } catch (error) {
        // A failed optional chunk load must not poison every subsequent open.
        // Disposal or a newer load may already own a different promise.
        if (coordinatorPromise === pending) coordinatorPromise = null;
        throw error;
    }
}

function onCoordinatorLoadFailure(): void {
    if (!isOpen.value || coordinator) return;
    loading.value = false;
    errorMessage.value = 'Search could not start. Close and reopen search to retry.';
}

/** Release coordinator resources. Used by tests and full teardown. */
export function disposeCommandPalette(): void {
    cancelCoordinatorIdleDispose();
    coordinatorLoadGeneration += 1;
    releasePreview();
    unsubscribeSnapshot?.();
    unsubscribeSnapshot = null;
    unbindLifecycle?.();
    unbindLifecycle = null;
    coordinator?.dispose();
    coordinator = null;
    coordinatorPromise = null;
    isOpen.value = false;
    pendingActions = new Set();
    query.value = '';
    loading.value = false;
    results.value = [];
    statuses.value = [];
    parsedCategoryId.value = undefined;
    activeKey.value = null;
    hoverLock.value = 'keyboard';
    pointerArmedKey.value = null;
    actionTrayOpen.value = false;
    errorMessage.value = null;
    announcement.value = '';
    previousFocus = null;
}

const liveChats = computed(() => isOpen.value && !parsedCategoryId.value
    ? agentShortcuts(query.value) : []);

const groups = computed<PaletteResultGroup[]>(() => {
    const categoryById = new Map(
        listPaletteCategories().map((category) => [category.id, category])
    );
    const ordered: PaletteResultGroup[] = [];
    const byCategory = new Map<string, PaletteResultGroup>();
    for (const result of results.value) {
        let group = byCategory.get(result.categoryId);
        if (!group) {
            const category = categoryById.get(result.categoryId);
            group = {
                categoryId: result.categoryId,
                label: category?.label ?? titleize(result.categoryId),
                icon: category?.icon,
                results: [],
            };
            byCategory.set(result.categoryId, group);
            ordered.push(group);
        }
        group.results.push(result);
    }
    if (liveChats.value.length) {
        const group = { categoryId: 'agents', label: 'Agents', icon: 'i-lucide-bot', results: liveChats.value };
        if (group.results[0]?.score === 2) ordered.unshift(group);
        else ordered.push(group);

        // Live titles join after the coordinator has capped its own results.
        let remaining = PALETTE_MAX_TOTAL;
        for (const entry of ordered) {
            if (entry.results.length > remaining) entry.results = entry.results.slice(0, remaining);
            remaining -= entry.results.length;
        }
        return ordered.filter(entry => entry.results.length);
    }
    return ordered;
});

const flatResults = computed<PaletteResult[]>(() =>
    groups.value.flatMap((group) => group.results)
);

const activeResult = computed<PaletteResult | null>(() => {
    const key = activeKey.value;
    if (!key) return null;
    return flatResults.value.find((result) => result.key === key) ?? null;
});

// A lock, disconnect, or workspace change can remove a title mid-search.
watch(liveChats, (rows) => {
    if (previewResult.value?.sourceId === AGENT_SHORTCUTS && !rows.includes(previewResult.value)) {
        disposeDisplayedPreview();
    }
    if (!isOpen.value) return;
    if (activeResult.value?.sourceId === AGENT_SHORTCUTS) void hydrateActivePreview();
    else if (!activeResult.value) reconcileActiveKey(false);
});

const secondaryActions = computed<readonly PaletteAction[]>(() => {
    const result = activeResult.value;
    const actions = result?.secondaryActions ?? [];
    const target = result?.primaryAction.target;
    const hostContext = getPaletteHostContext();
    if (target?.kind !== 'sidebar-plugin' || !hostContext?.setSidebarPluginPinned) return actions;
    const pinned = hostContext.isSidebarPluginPinned?.(target.pageId) ?? false;
    return [{
        id: `sidebar-pin:${target.pageId}`,
        label: pinned ? 'Unpin from sidebar' : 'Pin to sidebar',
        icon: pinned ? 'i-lucide-pin-off' : 'i-lucide-pin',
        target: { kind: 'sidebar-plugin', pageId: target.pageId, pinned: !pinned },
        closeOnSuccess: false,
    }, ...actions];
});

const failedStatuses = computed(() =>
    statuses.value.filter((status) => status.state === 'error')
);

const categories = computed<PaletteCategory[]>(() => {
    return listPaletteCategories();
});

/** Source id -> human label, used for indexing and failure notices. */
const sourceLabels = computed<Record<string, string>>(() => {
    const labels: Record<string, string> = {};
    for (const source of listPaletteSources()) labels[source.id] = source.label;
    return labels;
});

// Live-region copy. Announcements never move focus; they only describe changes
// the user cannot see (result counts, loading, source failures).
watch(
    () => [isOpen.value, loading.value, flatResults.value.length] as const,
    ([open_, isLoading, count]) => {
        if (!open_) return;
        if (isLoading) {
            announcement.value = 'Searching…';
            return;
        }
        announcement.value =
            count === 0
                ? 'No results'
                : `${count} result${count === 1 ? '' : 's'} available`;
    }
);

watch(failedStatuses, (failed) => {
    if (!isOpen.value || !failed.length) return;
    announcement.value = `${failed.length} search source${
        failed.length === 1 ? '' : 's'
    } unavailable`;
});

function isSelectable(result: PaletteResult): boolean {
    return !result.primaryAction.disabled;
}

function reconcileActiveKey(queryChanged: boolean): void {
    const list = flatResults.value;
    if (!list.length) {
        if (activeKey.value !== null) setActiveKey(null);
        return;
    }
    if (!queryChanged && activeKey.value && list.some((r) => r.key === activeKey.value)) return;
    const first = list.find(isSelectable) ?? list[0];
    setActiveKey(first ? first.key : null);
}

function setActiveKey(key: string | null): void {
    if (activeKey.value === key) return;
    activeKey.value = key;
    actionTrayOpen.value = false;
    void hydrateActivePreview();
}

/** Stop loading a preview without touching the one on screen. */
function cancelPreviewRequest(): void {
    previewGeneration += 1;
    previewAbort?.abort();
    previewAbort = null;
    if (stalePreviewTimer) clearTimeout(stalePreviewTimer);
    stalePreviewTimer = null;
    previewLoading.value = false;
}

/** Remove the displayed preview and release its resources (object URLs). */
function disposeDisplayedPreview(): void {
    const cleanup = previewCleanup;
    previewCleanup = null;
    preview.value = null;
    previewResult.value = null;
    previewScope = null;
    cleanup?.();
}

function releasePreview(): void {
    cancelPreviewRequest();
    disposeDisplayedPreview();
}

/** Replace the displayed pair at once, then release the one it replaced. */
function showPreview(result: PaletteResult, next: PalettePreview, scope: number): void {
    const previousCleanup = previewCleanup;
    preview.value = next;
    previewResult.value = result;
    previewCleanup = next.cleanup ?? null;
    previewScope = scope;
    if (previousCleanup !== previewCleanup) previousCleanup?.();
}

/** Best effort: the preview image element still handles its own load error. */
function decodePreviewImage(url: string | undefined): Promise<void> | undefined {
    if (!url || typeof Image === 'undefined') return undefined;
    const image = new Image();
    if (typeof image.decode !== 'function') return undefined;
    image.src = url;
    return image.decode().catch(() => {
        // Shown as-is; the <img> reports the failure.
    });
}

async function hydrateActivePreview(): Promise<void> {
    cancelPreviewRequest();
    const result = activeResult.value;
    const scope = getWorkspaceGeneration();
    // Nothing selected, or another workspace's preview: clear it now.
    if (!result || !coordinator || (previewScope !== null && previewScope !== scope)) {
        disposeDisplayedPreview();
    }
    if (!result || !coordinator) return;
    if (liveChats.value.includes(result)) {
        showPreview(result, {
            title: result.title, categoryId: result.categoryId, description: result.subtitle,
        }, scope);
        return;
    }

    const generation = previewGeneration;
    const controller =
        typeof AbortController === 'function' ? new AbortController() : null;
    previewAbort = controller;
    previewLoading.value = true;
    if (previewResult.value && previewResult.value !== result) {
        stalePreviewTimer = setTimeout(() => {
            stalePreviewTimer = null;
            if (generation === previewGeneration) disposeDisplayedPreview();
        }, STALE_PREVIEW_HOLD_MS);
    }

    try {
        const hydrated = await coordinator.hydratePreview(result, {
            signal: controller?.signal,
        });
        // Decode before the swap, so the new image lays out at its size at once.
        const decoding = generation === previewGeneration && scope === getWorkspaceGeneration()
            ? decodePreviewImage(hydrated.imageObjectUrl) : undefined;
        if (decoding) await decoding;
        if (generation !== previewGeneration || scope !== getWorkspaceGeneration()) {
            hydrated.cleanup?.();
            return;
        }
        showPreview(result, hydrated, scope);
    } catch {
        if (generation !== previewGeneration || scope !== getWorkspaceGeneration()) return;
        showPreview(result, {
            title: result.title,
            categoryId: result.categoryId,
            unavailable: true,
        }, scope);
    } finally {
        if (generation === previewGeneration) {
            previewLoading.value = false;
            if (stalePreviewTimer) clearTimeout(stalePreviewTimer);
            stalePreviewTimer = null;
        }
    }
}

function open(): void {
    cancelCoordinatorIdleDispose();
    if (isOpen.value) {
        focusToken.value += 1;
        return;
    }
    if (typeof document !== 'undefined') {
        const active = document.activeElement;
        previousFocus = active instanceof HTMLElement ? active : null;
    }
    // Normally cleared after the leave transition; covers a missed one.
    if (clearQueryOnOpen) clearClosedQuery();
    disposeDisplayedPreview();
    isOpen.value = true;
    errorMessage.value = null;
    focusToken.value += 1;
    hoverLock.value = 'keyboard';
    pointerArmedKey.value = null;
    void (async () => {
        const instance = await ensureCoordinator();
        if (!isOpen.value || instance !== coordinator) return;
        applySnapshot(instance.getSnapshot());
        instance.setQuery(query.value);
    })().catch(onCoordinatorLoadFailure);
}

// The query and results stay while the dialog fades out; resetting them on
// close swapped the list to default results mid-transition.
let clearQueryOnOpen = false;
function clearClosedQuery(): void {
    clearQueryOnOpen = false;
    query.value = '';
    coordinator?.setQuery('');
}

function close(): void {
    if (!isOpen.value) return;
    isOpen.value = false;
    pendingActions = new Set();
    clearQueryOnOpen = true;
    actionTrayOpen.value = false;
    hoverLock.value = 'keyboard';
    pointerArmedKey.value = null;
    errorMessage.value = null;
    // The preview stays painted while the dialog fades out; resetAfterClose
    // releases it after the leave transition.
    cancelPreviewRequest();
    const target = previousFocus;
    previousFocus = null;
    if (target?.isConnected) {
        try {
            target.focus();
        } catch {
            // Restoring focus is best-effort.
        }
    }
    scheduleCoordinatorIdleDispose();
}

function setQuery(next: string): void {
    query.value = next;
    errorMessage.value = null;
    // New results should follow the query, not wherever the cursor happens to rest.
    hoverLock.value = 'keyboard';
    pointerArmedKey.value = null;
    void (async () => {
        const instance = coordinator ?? (await ensureCoordinator());
        if (instance !== coordinator || query.value !== next) return;
        instance.setQuery(next);
    })().catch(onCoordinatorLoadFailure);
}

/** Pointer-driven selection: ignored while a keyboard selection holds the lock. */
function hoverActive(key: string): void {
    if (hoverLock.value || actionTrayOpen.value) return;
    setActiveKey(key);
}

function moveActive(delta: number): void {
    hoverLock.value = 'keyboard';
    pointerArmedKey.value = null;
    const list = flatResults.value;
    if (!list.length) return;
    const selectable = list.filter(isSelectable);
    if (!selectable.length) return;

    const currentIndex = selectable.findIndex((r) => r.key === activeKey.value);
    const nextIndex =
        currentIndex < 0
            ? delta > 0
                ? 0
                : selectable.length - 1
            : (currentIndex + delta + selectable.length) % selectable.length;
    const next = selectable[nextIndex];
    if (next) setActiveKey(next.key);
}

async function runAction(
    action: PaletteAction,
    sourceId?: string,
    expectedPluginGeneration?: number
): Promise<void> {
    // Rows from the previous query can still be painted while the next search runs.
    if (loading.value) return;
    const hostContext = getPaletteHostContext();
    if (!hostContext) {
        errorMessage.value = 'Navigation is unavailable right now.';
        return;
    }
    const workspaceGeneration = getWorkspaceGeneration();
    // Ephemeral rows have no registered index source. Only permit an action
    // still owned by the visible row, never a caller-supplied pane target.
    if (sourceId === AGENT_SHORTCUTS) {
        if (!liveChats.value.some(row => row.primaryAction === action)) return;
        sourceId = undefined;
    }
    // Search refreshes can replace the row object while Enter repeats or a
    // second tap arrives. Reserve only this action in this palette session.
    const pending = pendingActions;
    const key = JSON.stringify([workspaceGeneration, sourceId, expectedPluginGeneration, action.id, action.target]);
    if (pending.has(key)) return;
    pending.add(key);
    const result = await executePaletteAction({
        host: hostContext,
        action,
        sourceId,
        expectedPluginGeneration,
    }).finally(() => pending.delete(key));
    // Navigation owns its work; only its originating workspace may consume feedback.
    if (workspaceGeneration !== getWorkspaceGeneration()) return;
    if (result.ok && result.superseded) return;
    if (result.ok) {
        errorMessage.value = null;
        const shouldClose =
            action.closeOnSuccess !== false && result.closeOnSuccess !== false;
        if (shouldClose) close();
        return;
    }
    errorMessage.value = result.error.message;
    announcement.value = `Action failed: ${result.error.message}`;
    if (
        result.error.code === 'not-found' ||
        result.error.code === 'forbidden' ||
        result.error.code === 'stale-plugin'
    ) {
        void coordinator?.ensureWarm();
    }
}

async function runPrimary(): Promise<void> {
    const result = activeResult.value;
    if (!result) return;
    await runAction(
        result.primaryAction,
        result.sourceId,
        result.pluginGeneration
    );
}

/**
 * Pointer activation is deliberately two-stage. The first click selects and
 * locks the preview, even when search already made that row active. A second
 * click on the same still-active row executes its primary action.
 */
async function activateByPointer(key: string, previewOnly = false): Promise<void> {
    if (!previewOnly && pointerArmedKey.value === key && activeKey.value === key) {
        await runPrimary();
        return;
    }
    // A mobile sheet can be dismissed and reopened without arming a second
    // tap to navigate. Desktop keeps its select-then-open interaction.
    pointerArmedKey.value = previewOnly ? null : key;
    hoverLock.value = 'pointer';
    setActiveKey(key);
}

function openActionTray(includePrimary = false): boolean {
    const actions = secondaryActions.value;
    const hasEnabled = actions.some((action) => !action.disabled);
    if (!hasEnabled && !(includePrimary && activeResult.value?.primaryAction)) {
        announcement.value = 'No additional actions available';
        actionTrayOpen.value = false;
        return false;
    }
    actionTrayOpen.value = true;
    return true;
}

function setCategoryFilter(categoryId: string | null): void {
    const aliases = new Map<string, string>();
    for (const category of categories.value) {
        for (const alias of category.aliases) aliases.set(alias.trim().toLowerCase(), category.id);
    }
    const parsed = parsePaletteQuery(query.value, aliases);
    if (!categoryId) {
        setQuery(parsed.term);
        return;
    }
    const category = categories.value.find((entry) => entry.id === categoryId);
    const alias = category?.aliases[0]?.trim() ?? categoryId;
    setQuery(parsed.term ? `${alias}: ${parsed.term}` : `${alias}: `);
    focusToken.value += 1;
}

function titleize(value: string): string {
    if (!value) return 'Results';
    return value.charAt(0).toUpperCase() + value.slice(1).replace(/[-_]/g, ' ');
}

export function useCommandPalette(): CommandPaletteController {
    return {
        isOpen,
        query: computed({ get: () => query.value, set: setQuery }),
        loading,
        groups,
        flatResults,
        activeKey,
        activeResult,
        activeCategoryId: computed(() => parsedCategoryId.value),
        statuses: computed(() => statuses.value),
        failedStatuses,
        sourceLabels,
        categories,
        preview,
        previewLoading,
        /** The result whose preview is displayed; lags activeResult while the next loads. */
        previewResult: computed(() => previewResult.value ? previewResult.value : activeResult.value),
        /** True while the previous preview stays shown for a newer selection. */
        previewStale: computed(() => Boolean(previewResult.value && activeResult.value
            && previewResult.value.key !== activeResult.value.key)),
        actionTrayOpen,
        secondaryActions,
        announcement,
        errorMessage,
        focusToken,
        open,
        close,
        resetAfterClose: () => {
            if (isOpen.value) return;
            disposeDisplayedPreview();
            if (clearQueryOnOpen) clearClosedQuery();
        },
        toggle: () => (isOpen.value ? close() : open()),
        setActive: (key: string) => {
            hoverLock.value = 'keyboard';
            pointerArmedKey.value = null;
            setActiveKey(key);
        },
        activateByPointer,
        hoverActive,
        releaseHoverLock: () => {
            if (hoverLock.value === 'keyboard') hoverLock.value = null;
        },
        moveActive,
        runPrimary,
        runAction,
        openActionTray,
        closeActionTray: () => {
            actionTrayOpen.value = false;
        },
        setCategoryFilter,
        retrySource: async (sourceId: string) => {
            await coordinator?.retrySource(sourceId);
        },
        announce: (message: string) => {
            announcement.value = message;
        },
        warm: async () => {
            // Search sources register after startup. Without them, an early search finds nothing.
            await ensureDeferredBootGroup('palette');
            await ensureCoordinator();
            if (!isOpen.value) scheduleCoordinatorIdleDispose();
        },
        getCoordinator: () => coordinator,
    };
}
