import { computed, getCurrentScope, onScopeDispose, shallowRef, watch, type ComputedRef, type Ref } from 'vue';
import type {
    WorkspaceNavigationResult,
    WorkspaceResource,
    WorkspaceTab,
    WorkspaceTabRuntime,
    WorkspaceTabStatus,
    WorkspaceTabsState,
} from '~/core/workspace-tabs/types';
import {
    activateTab as transitionActivateTab,
    bindTabToPane,
    closeSplit as transitionCloseSplit,
    closeTab as transitionCloseTab,
    createInitialState,
    isOnlyBlankChat,
    newBlankTab,
    openTab,
    promoteBlankChat as transitionPromoteBlankChat,
    reconcilePaneResource as transitionReconcilePaneResource,
    reopenClosedTab as transitionReopenClosedTab,
    reorderTab as transitionReorderTab,
    restoreSnapshot,
    revertActivation,
} from './workspace-tab-transitions';
import {
    useWorkspaceTabPersistence,
    type WorkspaceTabPersistenceIssue,
    type WorkspaceTabStorage,
} from './useWorkspaceTabPersistence';
import {
    createPaneActivationCoordinator,
    type PaneActivation,
    type WorkspaceTabHost,
} from './useWorkspaceTabHost';

type ActivationReason = 'pointer' | 'keyboard' | 'restore' | 'command';
type ActivationOutcome = 'activated' | 'failed' | 'superseded';

const NO_TAB: WorkspaceNavigationResult = { status: 'failed', tabId: null };

function measureWorkspaceTabAction(action: string): () => void {
    if (
        !import.meta.dev ||
        typeof performance === 'undefined' ||
        typeof performance.mark !== 'function' ||
        typeof performance.measure !== 'function'
    ) {
        return () => undefined;
    }
    const id = `workspace-tabs:${action}:${Math.random().toString(36).slice(2)}`;
    performance.mark(`${id}:start`);
    return () => {
        performance.mark(`${id}:end`);
        performance.measure(`workspace-tabs:${action}`, `${id}:start`, `${id}:end`);
    };
}

function sameSet<T>(a: ReadonlySet<T>, b: ReadonlySet<T>): boolean {
    if (a.size !== b.size) return false;
    for (const value of a) if (!b.has(value)) return false;
    return true;
}

function sameMap<K, V>(a: ReadonlyMap<K, V>, b: ReadonlyMap<K, V>): boolean {
    if (a.size !== b.size) return false;
    for (const [key, value] of a) {
        if (!b.has(key) || !Object.is(b.get(key), value)) return false;
    }
    return true;
}

function isAbortError(error: unknown): boolean {
    return error instanceof DOMException && error.name === 'AbortError';
}

function resourceEqual(a: WorkspaceResource, b: WorkspaceResource): boolean {
    if (a.kind !== b.kind) return false;
    if (a.kind === 'chat' && b.kind === 'chat') return a.threadId === b.threadId;
    if (a.kind === 'document' && b.kind === 'document') {
        return a.documentId === b.documentId;
    }
    if (a.kind === 'app' && b.kind === 'app') {
        return (
            a.appId === b.appId &&
            a.recordId === b.recordId &&
            a.instanceKey === b.instanceKey
        );
    }
    return false;
}

/**
 * Whether a pane's current tab already shows the resource the pane reports.
 * A record-less app pane describes itself by the runtime pane id, while the same
 * app opened as a tab is keyed by its own instance, so the two identities never
 * compare equal. An existing binding to the same record-less app is the same
 * view and must be kept, or every focus of that pane opens a second tab.
 */
function boundResourceMatches(
    bound: WorkspaceResource,
    reported: WorkspaceResource
): boolean {
    if (resourceEqual(bound, reported)) return true;
    if (bound.kind !== 'app' || reported.kind !== 'app') return false;
    if (bound.recordId || reported.recordId) return false;
    return (
        bound.appId === reported.appId &&
        Boolean(bound.instanceKey) &&
        Boolean(reported.instanceKey)
    );
}

export interface WorkspaceTabsOptions {
    host: WorkspaceTabHost;
    paneLimit: Ref<number> | ComputedRef<number>;
    isMobile: Ref<boolean> | ComputedRef<boolean>;
    workspaceId: () => string | null | undefined;
    profileId: () => string | null | undefined;
    storage?: WorkspaceTabStorage | null;
    /**
     * A chat without a thread may still hold an unsent composer draft. True
     * when the blank tab has none: it may be reused, or discarded when its
     * split closes.
     */
    canReuseActiveBlank?: (tabId: string) => boolean;
    /** Capture should make the outgoing view locally safe, never remotely block. */
    captureOutgoing?: (
        tabId: string,
        paneId: string,
        activation: PaneActivation
    ) => Promise<void>;
    restoreIncoming?: (
        tabId: string,
        paneId: string,
        activation: PaneActivation
    ) => Promise<void>;
    /** Removes records deleted or no longer accessible before pane binding. */
    filterRestoredTabs?: (
        tabs: readonly WorkspaceTab[]
    ) => Promise<readonly string[]>;
    onError?: (error: unknown, context: { tabId: string; action: string }) => void;
    /** Called once per local tab-layout storage failure episode. */
    onPersistenceIssue?: (issue: WorkspaceTabPersistenceIssue) => void;
}

export interface WorkspaceTabsRestoreOptions {
    /** Selection recorded on this history entry while the previous URL was still visible. */
    reloadTabId?: string;
    /**
     * A linked record (for example `/chat/:id`) to show in the active pane
     * instead of the saved active tab, so the saved tab never paints first.
     * Started alongside the restore lookup; resolves to null when the link is
     * missing or no longer current, and the saved layout restores unchanged.
     */
    linked?: () => Promise<WorkspaceResource | null | undefined>;
    /** Runs once the restored layout is committed, before its panes bind. */
    onCommitted?: () => void;
}

/**
 * Reactive orchestration for the local tab session. The host adapter owns the
 * mounted panes; this composable owns only the tab manifest and activation
 * transaction.
 */
export function useWorkspaceTabs(options: WorkspaceTabsOptions) {
    const firstPaneId = options.host.activePaneId() ?? options.host.paneIds()[0] ?? 'pane-0';
    const state = shallowRef<WorkspaceTabsState>(
        createInitialState({ paneId: firstPaneId })
    );
    const coordinator = createPaneActivationCoordinator();
    const outgoingActivations = new Map<string, Promise<void>>();
    let scopeGeneration = 0;
    const scopeLayout = shallowRef<'ready' | 'pending' | 'failed'>('ready');
    let disposed = false;
    const persistence = useWorkspaceTabPersistence({
        state,
        paneIds: options.host.paneIds,
        workspaceId: options.workspaceId,
        profileId: options.profileId,
        storage: options.storage,
        onIssue: options.onPersistenceIssue,
    });

    if (getCurrentScope()) onScopeDispose(() => {
        disposed = true;
        scopeGeneration++;
        coordinator.cancelAll();
    });

    function commit(next: WorkspaceTabsState): void {
        if (disposed) return;
        state.value = next;
        if (scopeLayout.value === 'ready') persistence.schedule();
    }

    // Keyboard pane navigation and split closure can change host focus without
    // activating a tab. Follow the settled pane without rebinding its content.
    watch([() => options.host.activePaneId(), () => state.value.activePaneId], ([paneId, active]) => {
        if (!paneId || paneId === active) return;
        const tabId = state.value.paneBindings.get(paneId);
        if (tabId) commit(transitionActivateTab(state.value, tabId));
    });

    function tabById(tabId: string) {
        return state.value.tabs.find((tab) => tab.id === tabId);
    }

    function updateRuntime(
        tabId: string,
        patch: Partial<WorkspaceTabRuntime>
    ): void {
        if (disposed || !tabById(tabId)) return;
        const existing = state.value.runtime.get(tabId);
        // An equivalent patch would only publish a new state object.
        if (existing && (Object.keys(patch) as (keyof WorkspaceTabRuntime)[])
            .every((key) => Object.is(existing[key], patch[key]))) return;
        const runtime = new Map(state.value.runtime);
        runtime.set(tabId, {
            status: 'idle',
            ...runtime.get(tabId),
            ...patch,
        });
        // Runtime status/view state is excluded from the persisted manifest.
        // Scheduling it during child startup can overwrite the unread saved
        // layout with the shell's temporary blank tab before restore runs.
        state.value = { ...state.value, runtime };
    }

    function updateCachedTitle(tabId: string, title: string): void {
        const normalized = title.trim().slice(0, 300);
        const current = tabById(tabId);
        if (!current || !normalized || current.cachedTitle === normalized) return;
        commit({
            ...state.value,
            tabs: state.value.tabs.map((tab) =>
                tab.id === tabId ? { ...tab, cachedTitle: normalized } : tab
            ),
        });
    }

    async function bindResourceToPane(
        paneId: string,
        resource: WorkspaceResource,
        activation: PaneActivation
    ): Promise<void> {
        const finishMeasure = measureWorkspaceTabAction('bind');
        try {
            await options.host.bindResourceToPane(paneId, resource, activation);
        } finally {
            finishMeasure();
        }
    }

    function paneShowing(tabId: string): string | undefined {
        return [...state.value.paneBindings.entries()].find(
            ([, boundTabId]) => boundTabId === tabId
        )?.[0];
    }

    /** A newer request owns the pane; don't leave the abandoned tab spinning. */
    function abandonActivation(tabId: string): ActivationOutcome {
        if (
            !paneShowing(tabId) &&
            state.value.runtime.get(tabId)?.status === 'loading'
        ) {
            updateRuntime(tabId, { status: 'idle' });
        }
        return 'superseded';
    }

    async function activate(
        tabId: string,
        _reason: ActivationReason,
        forceBind: boolean
    ): Promise<ActivationOutcome> {
        const finishMeasure = measureWorkspaceTabAction('activate');
        try {
            if (disposed) return 'superseded';
            const before = state.value;
            const target = before.tabs.find((tab) => tab.id === tabId);
            if (!target) return 'failed';
            const visiblePane = paneShowing(tabId);
            const next = transitionActivateTab(before, tabId);
            const paneId = next.activePaneId;
            if (!paneId) return 'failed';
            commit(next);
            options.host.focusPane(paneId);

            // A tab visible in another split already owns its component tree.
            // Its bind may still be loading. Merely focusing it must not abort
            // that work without starting a replacement bind.
            if (visiblePane === paneId && !forceBind) return 'activated';

            const activation = coordinator.begin(paneId);
            updateRuntime(tabId, { status: 'loading', errorMessage: undefined });

            const outgoingTabId = before.paneBindings.get(paneId);
            let settleOutgoing: (() => void) | undefined;
            let outgoingSettled: Promise<void> | undefined;
            let capturingOutgoing = false;
            let boundIncoming = false;
            if (outgoingTabId && outgoingTabId !== tabId) {
                // The manifest already points at the incoming tab, but the
                // outgoing view is still mounted until its save/bind finishes.
                outgoingSettled = new Promise<void>((resolve) => {
                    settleOutgoing = resolve;
                });
                outgoingActivations.set(outgoingTabId, outgoingSettled);
            }
            try {
                if (outgoingTabId && outgoingTabId !== tabId) {
                    capturingOutgoing = true;
                    await options.captureOutgoing?.(outgoingTabId, paneId, activation);
                    capturingOutgoing = false;
                    if (!activation.isCurrent()) return abandonActivation(tabId);
                }
                await bindResourceToPane(
                    paneId,
                    target.resource,
                    activation
                );
                if (!activation.isCurrent()) return abandonActivation(tabId);
                boundIncoming = true;
                await options.restoreIncoming?.(tabId, paneId, activation);
                if (!activation.isCurrent()) return abandonActivation(tabId);
                updateRuntime(tabId, { status: 'idle' });
                return 'activated';
            } catch (error) {
                // A local storage transaction can also throw AbortError. Only a
                // superseded activation can leave rollback to its successor.
                if (!activation.isCurrent()) {
                    return abandonActivation(tabId);
                }
                // Other operations may have committed while this one awaited,
                // so undo only this pane's binding and focus.
                commit(revertActivation(state.value, before, next, paneId));
                if (state.value.activePaneId) options.host.focusPane(state.value.activePaneId);
                const outgoing = before.tabs.find(tab => tab.id === outgoingTabId);
                if (boundIncoming && outgoing && outgoing.id !== tabId) {
                    try {
                        await bindResourceToPane(paneId, outgoing.resource, activation);
                        if (!activation.isCurrent()) return abandonActivation(tabId);
                        await options.restoreIncoming?.(outgoing.id, paneId, activation);
                    } catch (restoreError) {
                        if (activation.isCurrent()) {
                            options.onError?.(restoreError, { tabId: outgoing.id, action: 'restore-outgoing' });
                        }
                    }
                    if (!activation.isCurrent()) return abandonActivation(tabId);
                }
                // A refused save never attempted to load the destination.
                const previous = before.runtime.get(tabId);
                updateRuntime(tabId, capturingOutgoing ? {
                    status: previous?.status === 'error' ? 'error' : 'idle',
                    errorMessage: previous?.errorMessage,
                } : {
                    status: 'error',
                    errorMessage:
                        error instanceof Error
                            ? error.message
                            : 'Unable to open tab',
                });
                options.onError?.(error, { tabId, action: 'activate' });
                return 'failed';
            } finally {
                settleOutgoing?.();
                if (outgoingTabId && outgoingActivations.get(outgoingTabId) === outgoingSettled) {
                    outgoingActivations.delete(outgoingTabId);
                }
            }
        } finally {
            finishMeasure();
        }
    }

    async function activateTab(
        tabId: string,
        reason: ActivationReason = 'pointer',
        forceBind = false
    ): Promise<boolean> {
        return (await activate(tabId, reason, forceBind)) === 'activated';
    }

    function navigated(
        tabId: string,
        outcome: ActivationOutcome
    ): WorkspaceNavigationResult {
        return { status: outcome, tabId };
    }

    async function openResource(
        resource: WorkspaceResource,
        options_: {
            target?: 'active' | 'background' | 'split';
            allowDuplicate?: boolean;
            reuseActiveBlank?: boolean;
            title?: string;
        } = {}
    ): Promise<WorkspaceNavigationResult> {
        if (disposed) return NO_TAB;
        const finishMeasure = measureWorkspaceTabAction('open');
        try {
        if (options_.target === 'split') return openInSplit(resource, options_);
        const opened = openTab(state.value, resource, {
            allowDuplicate: options_.allowDuplicate,
            title: options_.title,
            reuseActiveBlank: options_.target !== 'background' && options_.reuseActiveBlank !== false &&
                resource.kind === 'chat' &&
                options.canReuseActiveBlank?.(state.value.activeTabId) !== false,
        });
        // The activation transaction must still see the outgoing binding.
        // Deduplication's pure transition has already selected the existing tab.
        if (!opened.existing) commit(opened.state);
        if (!opened.tabId) return NO_TAB;
        if (opened.existing && options_.title) updateCachedTitle(opened.tabId, options_.title);
        if (options_.target === 'background') {
            return { status: 'created', tabId: opened.tabId };
        }
        return navigated(opened.tabId, await activate(opened.tabId, 'command', true));
        } finally {
            finishMeasure();
        }
    }

    async function newTab(): Promise<WorkspaceNavigationResult> {
        if (disposed) return NO_TAB;
        const finishMeasure = measureWorkspaceTabAction('new');
        try {
        // A user explicitly pressed New tab: do not reuse the current blank
        // composer, even when it has not received any text yet.
        const opened = newBlankTab(state.value, { reuseActiveBlank: false });
        commit(opened.state);
        if (!opened.tabId) return NO_TAB;
        return navigated(opened.tabId, await activate(opened.tabId, 'command', false));
        } finally {
            finishMeasure();
        }
    }

    async function newSplit(): Promise<WorkspaceNavigationResult> {
        if (disposed) return NO_TAB;
        const paneId = options.host.addPane();
        if (!paneId) return NO_TAB;
        const opened = newBlankTab(state.value, { reuseActiveBlank: false });
        if (!opened.tabId) return NO_TAB;
        commit(bindTabToPane(opened.state, paneId, opened.tabId));
        return navigated(opened.tabId, await activate(opened.tabId, 'command', true));
    }

    async function openTabInSplit(tabId: string): Promise<WorkspaceNavigationResult> {
        if (disposed) return NO_TAB;
        if (!state.value.tabs.some((tab) => tab.id === tabId)) return NO_TAB;
        // Visible tabs already own a pane; focus it without duplicating the tab.
        if (paneShowing(tabId)) {
            return navigated(tabId, await activate(tabId, 'command', false));
        }
        const paneId = options.host.addPane();
        if (!paneId) return { status: 'failed', tabId };
        commit(bindTabToPane(state.value, paneId, tabId));
        return navigated(tabId, await activate(tabId, 'command', true));
    }

    async function openInSplit(
        resource: WorkspaceResource,
        options_: { allowDuplicate?: boolean } = {}
    ): Promise<WorkspaceNavigationResult> {
        if (disposed) return NO_TAB;
        const opened = openTab(state.value, resource, {
            allowDuplicate: options_.allowDuplicate ?? false,
            reuseActiveBlank: false,
        });
        if (!opened.tabId) return NO_TAB;
        // openTab already rebound the active pane to an existing tab without
        // loading it; let the split path focus or bind that tab itself.
        if (opened.existing) return openTabInSplit(opened.tabId);
        const paneId = options.host.addPane();
        if (!paneId) return NO_TAB;
        commit(bindTabToPane(opened.state, paneId, opened.tabId));
        return navigated(opened.tabId, await activate(opened.tabId, 'command', true));
    }

    async function closeTab(tabId: string): Promise<boolean> {
        if (disposed || isOnlyBlankChat(state.value, tabId)) return false;
        const finishMeasure = measureWorkspaceTabAction('close');
        try {
        const generation = scopeGeneration;
        // Closing an apparently hidden outgoing tab must not remove the only
        // safe rollback target while its view is still mounted and saving.
        let outgoing = outgoingActivations.get(tabId);
        while (outgoing) {
            await outgoing;
            if (generation !== scopeGeneration) return false;
            outgoing = outgoingActivations.get(tabId);
        }
        const paneId = paneShowing(tabId);
        const activation = paneId ? coordinator.begin(paneId) : null;
        try {
            if (paneId && activation) {
                await options.captureOutgoing?.(tabId, paneId, activation);
                if (!activation.isCurrent()) return false;
            }
        } catch (error) {
            if (activation?.isCurrent() || !isAbortError(error)) options.onError?.(error, { tabId, action: 'close' });
            return false;
        }

        // Saving the outgoing view awaits, and other tab operations may have
        // committed meanwhile; close against the live state, not a snapshot.
        const livePaneId = paneShowing(tabId);
        const closed = transitionCloseTab(state.value, tabId);
        if (!closed.closed) return false;
        if (closed.paneToClose) {
            try {
                await options.host.closePane(closed.paneToClose);
            } catch (error) {
                if (generation === scopeGeneration && (activation?.isCurrent() || !isAbortError(error))) {
                    options.onError?.(error, { tabId, action: 'close' });
                }
                return false;
            }
            if (generation !== scopeGeneration || options.host.paneIds().includes(closed.paneToClose)) return false;
            coordinator.cancel(closed.paneToClose);
            // Host close hooks can update bindings while the save awaits.
            commit(transitionCloseTab(state.value, tabId).state);
            return true;
        }
        commit(closed.state);
        if (livePaneId) {
            const replacementId = closed.state.paneBindings.get(livePaneId);
            const replacement = replacementId
                ? closed.state.tabs.find((tab) => tab.id === replacementId)
                : undefined;
            if (replacement) {
                // Keep restore and failure behavior identical to a direct tab
                // switch after the close has committed.
                await activateTab(replacement.id, 'command', true);
            }
        }
        return true;
        } finally {
            finishMeasure();
        }
    }

    async function closeSplit(paneId = state.value.activePaneId): Promise<boolean> {
        if (disposed || !paneId || options.host.paneIds().length <= 1) return false;
        const tabId = state.value.paneBindings.get(paneId);
        const generation = scopeGeneration;
        const activation = coordinator.begin(paneId);
        try {
            if (tabId) await options.captureOutgoing?.(tabId, paneId, activation);
            if (!activation.isCurrent()) return false;
            // Decide while the split's composer is mounted: the check captures
            // its pending draft. A blank tab with a draft is kept.
            const discardBlankTabId = tabId && isUntouchedBlankChat(tabId) ? tabId : undefined;
            await options.host.closePane(paneId);
            if (generation !== scopeGeneration || options.host.paneIds().includes(paneId)) return false;
            commit(transitionCloseSplit(state.value, paneId, undefined, discardBlankTabId));
            coordinator.cancel(paneId);
            return true;
        } catch (error) {
            if (generation === scopeGeneration && (activation.isCurrent() || !isAbortError(error)) && tabId) {
                options.onError?.(error, { tabId, action: 'close-split' });
            }
            return false;
        }
    }

    async function reopenClosedTab(): Promise<WorkspaceNavigationResult> {
        if (disposed) return NO_TAB;
        const previous = state.value;
        if (!previous.recentlyClosed.length) return NO_TAB;
        const next = transitionReopenClosedTab(previous);
        const tabId = next.activeTabId;
        if (next === previous || !next.tabs.some((tab) => tab.id === tabId)) return NO_TAB;
        // Restore the tab and its runtime first; activation captures the view
        // currently mounted before changing any pane binding.
        commit({ ...next, activeTabId: previous.activeTabId,
            activePaneId: previous.activePaneId, paneBindings: previous.paneBindings });
        return navigated(tabId, await activate(tabId, 'command', true));
    }

    function reorderTab(tabId: string, index: number): void {
        const finishMeasure = measureWorkspaceTabAction('reorder');
        commit(transitionReorderTab(state.value, tabId, index));
        finishMeasure();
    }

    function promoteBlankChat(tabId: string, threadId: string): void {
        commit(transitionPromoteBlankChat(state.value, tabId, threadId));
    }

    function paneClosedExternally(paneId: string): void {
        // The pane is already gone, so its pending draft cannot be captured;
        // keep its tab rather than risk discarding unsent text.
        coordinator.cancel(paneId);
        commit(transitionCloseSplit(state.value, paneId));
    }

    function isUntouchedBlankChat(tabId: string): boolean {
        const tab = state.value.tabs.find((entry) => entry.id === tabId);
        return Boolean(tab?.ephemeral && tab.resource.kind === 'chat' && tab.resource.threadId === null &&
            options.canReuseActiveBlank?.(tabId) !== false);
    }

    /** Reuse or insert the linked resource's tab and bind it to the active pane. */
    function showLinkedResource(
        restored: WorkspaceTabsState,
        resource: WorkspaceResource
    ): WorkspaceTabsState {
        // Same reuse rule as opening the link in the active pane afterwards.
        const opened = openTab(restored, resource, {
            reuseActiveBlank: resource.kind === 'chat' &&
                options.canReuseActiveBlank?.(restored.activeTabId) !== false,
        });
        if (!opened.tabId) return restored;
        return opened.existing ? opened.state : transitionActivateTab(opened.state, opened.tabId);
    }

    async function applySnapshot(
        snapshot: ReturnType<typeof persistence.restore>,
        generation: number,
        restoreOptions: WorkspaceTabsRestoreOptions = {}
    ): Promise<boolean> {
        if (!snapshot || generation !== scopeGeneration) return false;
        // Resolve the link while saved tabs are checked; neither depends on the other.
        const linkedLookup = restoreOptions.linked
            ? restoreOptions.linked().catch(() => null)
            : Promise.resolve(null);
        if (options.filterRestoredTabs) {
            try {
                const available = new Set(
                    await options.filterRestoredTabs(snapshot.tabs)
                );
                if (generation !== scopeGeneration) return false;
                const tabs = snapshot.tabs.filter((tab) => available.has(tab.id));
                if (tabs.length !== snapshot.tabs.length) {
                    const visibleTabIds = snapshot.visibleTabIds.filter((tabId) =>
                        available.has(tabId)
                    );
                    snapshot = {
                        ...snapshot,
                        tabs,
                        activeTabId:
                            available.has(snapshot.activeTabId)
                                ? snapshot.activeTabId
                                : tabs[0]?.id ?? snapshot.activeTabId,
                        visibleTabIds,
                        activeVisibleIndex: Math.max(
                            0,
                            visibleTabIds.indexOf(snapshot.visibleTabIds[snapshot.activeVisibleIndex] ?? '')
                        ),
                    };
                }
            } catch (error) {
                if (generation !== scopeGeneration) return false;
                // Local metadata may be unavailable while the shell starts.
                // Keep a validated snapshot rather than discarding a session.
                options.onError?.(error, {
                    tabId: snapshot.activeTabId,
                    action: 'filter-restore',
                });
            }
        }
        const linked = await linkedLookup;
        if (generation !== scopeGeneration) return false;
        const wantedPaneCount = Math.max(
            1,
            Math.min(
                snapshot.visibleTabIds.length,
                options.isMobile.value ? 1 : Math.max(1, options.paneLimit.value)
            )
        );
        while (options.host.paneIds().length > wantedPaneCount) {
            const paneId = options.host.paneIds().at(-1);
            if (!paneId) break;
            coordinator.cancel(paneId);
            await options.host.closePane(paneId);
            if (generation !== scopeGeneration || options.host.paneIds().includes(paneId)) return false;
        }
        while (options.host.paneIds().length < wantedPaneCount) {
            if (!options.host.addPane()) break;
        }
        let restored = restoreSnapshot(snapshot, {
            paneIds: options.host.paneIds(),
            paneLimit: options.paneLimit.value,
            isMobile: options.isMobile.value,
        });
        // Check the validated layout before the old URL can replace its active tab.
        if (linked && restored.activeTabId !== restoreOptions.reloadTabId) {
            restored = showLinkedResource(restored, linked);
        }
        // Claim each pane before publishing the layout. A later navigation
        // owns its pane even when it opens the same tab during restore.
        const bindings = [...restored.paneBindings].map(([paneId, tabId]) => ({
            paneId, tabId, activation: coordinator.begin(paneId),
        }));
        scopeLayout.value = 'ready';
        commit(restored);
        restoreOptions.onCommitted?.();
        if (restored.activePaneId) options.host.focusPane(restored.activePaneId);
        const bindPane = async ({ paneId, tabId, activation }: typeof bindings[number]): Promise<boolean> => {
            if (!activation.isCurrent()) return false;
            const tab = restored.tabs.find((entry) => entry.id === tabId);
            if (!tab) return true;
            // Another split may have navigated while the focused pane loaded.
            const current = tabById(tabId);
            if (state.value.paneBindings.get(paneId) !== tabId ||
                !current || !resourceEqual(current.resource, tab.resource)) return false;
            await bindResourceToPane(paneId, tab.resource, activation);
            return activation.isCurrent() && generation === scopeGeneration;
        };
        // The focused pane loads first; the other splits then load together.
        const active = bindings.find(({ paneId }) => paneId === restored.activePaneId);
        const activeBound = !active || await bindPane(active);
        if (generation !== scopeGeneration) return false;
        const others = await Promise.all(bindings.filter((entry) => entry !== active).map(bindPane));
        return activeBound && others.every(Boolean);
    }

    async function resetScope(generation: number): Promise<boolean> {
        while (options.host.paneIds().length > 1) {
            const paneId = options.host.paneIds().at(-1);
            if (!paneId) break;
            coordinator.cancel(paneId);
            await options.host.closePane(paneId);
            if (generation !== scopeGeneration || options.host.paneIds().includes(paneId)) return false;
        }
        const paneId = options.host.paneIds()[0] ?? options.host.addPane();
        if (!paneId || generation !== scopeGeneration) return false;
        const next = createInitialState({ paneId });
        scopeLayout.value = 'ready';
        commit(next);
        options.host.focusPane(paneId);
        const activation = coordinator.begin(paneId);
        await bindResourceToPane(paneId, next.tabs[0]!.resource, activation);
        return activation.isCurrent() && generation === scopeGeneration;
    }

    async function restore(restoreOptions: WorkspaceTabsRestoreOptions = {}): Promise<boolean> {
        if (disposed) return false;
        const finishMeasure = measureWorkspaceTabAction('restore');
        const generation = ++scopeGeneration;
        try {
            const snapshot = persistence.restore();
            if (!snapshot) {
                // A fresh scope needs its initial blank tab saved deliberately,
                // after the existing manifest has been checked for recovery.
                scopeLayout.value = 'ready';
                persistence.schedule();
                return false;
            }
            return applySnapshot(snapshot, generation, restoreOptions);
        } finally {
            finishMeasure();
        }
    }

    async function switchScope(
        workspaceId: string | null | undefined,
        profileId: string | null | undefined
    ): Promise<boolean> {
        if (disposed) return false;
        const generation = ++scopeGeneration;
        try {
            const snapshot = persistence.switchScope(workspaceId, profileId);
            // Protect a saved layout until it commits. A new workspace can
            // already save edits made while clearing the previous panes.
            scopeLayout.value = snapshot ? 'pending' : 'ready';
            // Clear mounted content before any asynchronous metadata lookup so
            // the previous workspace can never remain visible in the new one.
            const paneIds = options.host.paneIds();
            const firstPaneId = paneIds[0] ?? options.host.addPane();
            if (!firstPaneId) return false;
            const blank = createInitialState({ paneId: firstPaneId });
            commit(blank);
            options.host.focusPane(firstPaneId);
            const clearing = options.host.paneIds().map(async (paneId) => {
                const activation = coordinator.begin(paneId);
                await bindResourceToPane(
                    paneId,
                    { kind: 'chat', threadId: null },
                    activation
                );
                return activation.isCurrent();
            });
            if (!(await Promise.all(clearing)).every(Boolean)) return false;
            if (generation !== scopeGeneration) return false;
            return snapshot
                ? await applySnapshot(snapshot, generation)
                : await resetScope(generation);
        } finally {
            if (generation === scopeGeneration && scopeLayout.value === 'pending') {
                scopeLayout.value = 'failed';
            }
        }
    }

    /** Adopt an existing external pane mutation without rebinding it. */
    function reconcilePaneResource(
        paneId: string,
        resource: WorkspaceResource,
        options_: {
            allowDuplicate?: boolean;
            replaceCurrent?: boolean;
        } = {}
    ): string | null {
        if (disposed) return null;
        const currentTabId = state.value.paneBindings.get(paneId);
        const current = currentTabId ? tabById(currentTabId) : undefined;
        if (current && boundResourceMatches(current.resource, resource)) return current.id;
        const alreadyVisibleElsewhere = state.value.tabs.some((tab) => {
            if (!resourceEqual(tab.resource, resource)) return false;
            const boundPane = [...state.value.paneBindings.entries()].find(
                ([, tabId]) => tabId === tab.id
            )?.[0];
            return boundPane !== undefined && boundPane !== paneId;
        });
        if (
            current?.ephemeral &&
            current.resource.kind === 'chat' &&
            current.resource.threadId === null
        ) {
            const focused = transitionActivateTab(state.value, current.id);
            const opened = openTab(focused, resource, {
                allowDuplicate: options_.allowDuplicate ?? alreadyVisibleElsewhere,
                reuseActiveBlank: resource.kind === 'chat' && (resource.threadId !== null
                    || options.canReuseActiveBlank?.(current.id) !== false),
            });
            if (opened.tabId) {
                commit(bindTabToPane(opened.state, paneId, opened.tabId));
            }
            return opened.tabId;
        }
        const existingTarget = state.value.tabs.find((tab) =>
            resourceEqual(tab.resource, resource)
        );
        if (options_.replaceCurrent && current && !existingTarget) {
            commit({
                ...state.value,
                tabs: state.value.tabs.map((tab) =>
                    tab.id === current.id
                        ? {
                              ...tab,
                              resource: { ...resource } as WorkspaceResource,
                              cachedTitle:
                                  resource.kind === 'app'
                                      ? resource.appId
                                      : tab.cachedTitle,
                              ephemeral: false,
                              lastActivatedAt: Date.now(),
                          }
                        : tab
                ),
            });
            return current.id;
        }
        const reconciled = transitionReconcilePaneResource(
            state.value,
            paneId,
            resource,
            {
                allowDuplicate:
                    options_.allowDuplicate ?? alreadyVisibleElsewhere,
            }
        );
        if (import.meta.dev) {
            console.debug('[workspace-tabs] reconciled external pane resource', {
                paneId,
                tabId: reconciled.tabId,
                resource,
            });
        }
        commit(reconciled.state);
        return reconciled.tabId;
    }

    return {
        state,
        tabs: computed(() => state.value.tabs),
        activeTabId: computed(() => state.value.activeTabId),
        activePaneId: computed(() => state.value.activePaneId),
        // Keep the previous collection while its contents are unchanged, so
        // draft/view-state writes do not re-render every tab in the strip.
        visibleTabIds: computed<Set<string>>((previous) => {
            const next = new Set(state.value.paneBindings.values());
            return previous && sameSet(previous, next) ? previous : next;
        }),
        statusByTabId: computed<Map<string, WorkspaceTabStatus>>((previous) => {
            const next = new Map(
                [...state.value.runtime].map(([tabId, runtime]) => [
                    tabId,
                    runtime.status,
                ])
            );
            return previous && sameMap(previous, next) ? previous : next;
        }),
        canCloseSplit: computed(() => options.host.paneIds().length > 1),
        openResource,
        newTab,
        activateTab,
        closeTab,
        reopenClosedTab,
        reorderTab,
        promoteBlankChat,
        newSplit,
        closeSplit,
        openInSplit,
        openTabInSplit,
        restore,
        switchScope,
        reconcilePaneResource,
        paneClosedExternally,
        updateRuntime,
        updateCachedTitle,
        flushPersistence: () => scopeLayout.value === 'ready' && persistence.flush(),
        // A protected manifest cannot be flushed. Keep the unload guard active.
        persistenceStatus: computed(() => scopeLayout.value === 'failed' && persistence.status.value === 'ok'
            ? 'write_failed' as const : persistence.status.value),
        retryPersistence: () => scopeLayout.value === 'ready' && persistence.retry(),
        getCorruptLayoutBackup: persistence.getCorruptBackup,
        discardCorruptLayoutBackup: persistence.discardCorruptBackup,
    };
}
