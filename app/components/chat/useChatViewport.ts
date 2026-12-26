import {
    nextTick, onActivated, onBeforeUnmount, onDeactivated, shallowRef, watch,
    type ComponentPublicInstance, type Ref,
} from 'vue';
import { useEventListener, useResizeObserver } from '@vueuse/core';
import type { Or3ScrollViewState } from 'or3-scroll';
import type { WorkspaceTabScrollState } from '~/core/workspace-tabs/types';
import { disclosureMotionDuration } from '~/utils/motion';
import { useThemeOverrides } from '~/composables/useThemeResolver';
import { useChatList } from './message-layout';

export function useMessageArrival() {
    const enteringMessageKeys = shallowRef<ReadonlySet<string>>(new Set());
    let messageEntryTimer: ReturnType<typeof setTimeout> | undefined;

    function animateMessages(keys: string[]) {
        if (!keys.length) return;
        const duration = disclosureMotionDuration();
        if (!duration) return;
        clearTimeout(messageEntryTimer);
        enteringMessageKeys.value = new Set([...enteringMessageKeys.value, ...keys]);
        // The first turn may have to mount the virtual scroller before it paints.
        messageEntryTimer = setTimeout(() => {
            enteringMessageKeys.value = new Set();
        }, duration + 1_000);
    }

    function onMessageArrivalEnd(event: AnimationEvent, key: string) {
        if (event.animationName !== 'or3-content-enter') return;
        if (!enteringMessageKeys.value.has(key)) return;
        const remaining = new Set(enteringMessageKeys.value);
        remaining.delete(key);
        enteringMessageKeys.value = remaining;
    }

    function resetArrival() {
        clearTimeout(messageEntryTimer);
        enteringMessageKeys.value = new Set();
    }
    onBeforeUnmount(() => clearTimeout(messageEntryTimer));
    return { enteringMessageKeys, animateMessages, resetArrival, onMessageArrivalEnd };
}

type ScrollApi = {
    scrollToBottom?: (opts?: { smooth?: boolean }) => void;
    scrollToItemKey?: (key: string, opts?: { align?: 'start' | 'center' | 'end'; smooth?: boolean }) => void;
    captureScrollState?: () => Or3ScrollViewState;
    restoreScrollState?: (state?: Or3ScrollViewState) => Promise<void>;
    refreshMeasurements?: () => void;
};

/** Presentation state only. The owning pane supplies history and message actions. */
export function useChatViewport(
    props: { readonly threadId?: string; readonly tabId?: string },
    scrollContentKey: Readonly<Ref<string>>,
    viewActive: Readonly<Ref<boolean>>,
    empty: () => boolean,
) {
    const list = useChatList();
    const { atBottom, updateScroll, historyNavigation, hasScrolledPastTop } = list;
    const scroller = shallowRef<ScrollApi | null>(null);
    function bindScroller(element: Element | ComponentPublicInstance | null) {
        scroller.value = element as ScrollApi | null;
    }
    // Theme overrides
    const containerProps = useThemeOverrides({
        component: 'div',
        context: 'chat',
        identifier: 'chat.container',
        isNuxtUI: false,
    });


    const inputWrapperProps = useThemeOverrides({
        component: 'div',
        context: 'chat',
        identifier: 'chat.input-wrapper',
        isNuxtUI: false,
    });

    const innerInputContainerProps = useThemeOverrides({
        component: 'div',
        context: 'chat',
        identifier: 'chat.inner-input-container',
        isNuxtUI: false,
    });

    let lastScrollTop = 0;
    let lastScrollActivityAt = 0;
    function onScroll(payload: Parameters<typeof updateScroll>[0]) {
        // Once the cached view's DOM is detached the scroller reports zeros;
        // keep the last real position for reactivation.
        if (!viewActive.value || !(scroller.value as { $el?: HTMLElement } | null)?.$el?.isConnected) return;
        lastScrollActivityAt = Date.now();
        lastScrollTop = payload.scrollTop;
        updateScroll(payload);
    }

    function captureViewState() {
        const scrollState = scroller.value?.captureScrollState?.();
        return {
            scroll: {
                version: 1 as const,
                contentKey:
                    scrollState?.contentKey !== undefined
                        ? String(scrollState.contentKey)
                        : props.tabId ?? props.threadId,
                mode:
                    scrollState?.mode ??
                    (atBottom.value ? ('bottom' as const) : ('anchor' as const)),
                anchors: scrollState?.anchors?.map((anchor) => ({
                    key: String(anchor.key),
                    withinItem: anchor.withinItem,
                    fallbackIndex: anchor.index,
                })),
                scrollTop: scrollState?.scrollTop ?? lastScrollTop,
            } satisfies WorkspaceTabScrollState,
        };
    }

    /** Asked again after waiting, because a cached view can come back in between. */
    const isKept = () => keptViewRestored;
    async function restoreViewState(saved?: ReturnType<typeof captureViewState>) {
        // A cached view that is putting back its exact pixel position wins over
        // the tab's anchor memento, which cannot re-anchor reattached rows.
        if (!saved?.scroll || keptViewRestored) return;
        const revision = scrollRestoreRevision;
        await nextTick();
        if (revision !== scrollRestoreRevision || isKept() || empty()) return;
        if (!scroller.value) {
            await new Promise<void>((resolve) => {
                const stop = watch(scroller, (mountedScroller) => {
                    if (mountedScroller) finish();
                }, { flush: 'post' });
                function finish() {
                    stop();
                    pendingScrollRestores.delete(finish);
                    resolve();
                }
                pendingScrollRestores.add(finish);
            });
        }
        if (revision !== scrollRestoreRevision || isKept()) return;
        if (saved.scroll.mode === 'bottom') {
            scroller.value?.scrollToBottom?.({ smooth: false });
            return;
        }
        historyNavigation.value = true;
        // As on reactivation: hide the list until the anchor is back in place, so
        // an uncached tab never paints at the bottom first and then jumps.
        const restoringScroller = scroller.value;
        const root = (restoringScroller as { $el?: HTMLElement } | null)?.$el;
        let reveal: (() => void) | undefined;
        if (root && !revealRestoringScroll.value) {
            const previousVisibility = root.style.visibility;
            reveal = () => { root.style.visibility = previousVisibility; };
            revealRestoringScroll.value = reveal;
            root.style.visibility = 'hidden';
        }
        try {
            if (restoringScroller?.restoreScrollState) {
                await restoringScroller.restoreScrollState({
                    version: 1,
                    contentKey: saved.scroll.contentKey,
                    mode: saved.scroll.mode,
                    anchors: saved.scroll.anchors?.map((anchor) => ({
                        key: anchor.key,
                        withinItem: anchor.withinItem,
                        index: anchor.fallbackIndex,
                    })),
                    scrollTop: saved.scroll.scrollTop,
                });
                return;
            }
            // Compatibility fallback for a host that still provides an older scroll API.
            if (root) root.scrollTop = Math.max(0, saved.scroll.scrollTop);
        } finally {
            // A newer restore or navigation already revealed it (cancelScrollRestore).
            if (reveal && revealRestoringScroll.value === reveal) {
                reveal();
                revealRestoringScroll.value = undefined;
            }
        }
    }

    // The shell caches this view while a document tab shows in its pane. Moving
    // the DOM out and back resets its scroll, and the scroller cannot re-anchor
    // after the move. The messages are unchanged, so restore the last pixel
    // position seen by the scroll handler. A different thread is restored by its tab.
    let hiddenView: { threadId?: string; tabId?: string; top: number; bottom: boolean } | null = null;
    // The scroller's own event is not emitted for every scroll; read the element
    // directly while it is attached, before deactivation moves it out.
    let attachedScrollTop = 0;
    let attachedAtBottom = true;
    // Set while a reactivated view shows its own retained position, so the tab's
    // anchor memento (which cannot re-anchor reattached rows) does not move it.
    let keptViewRestored = false;
    let retainedScroller: ScrollApi | null = null;
    const listElement = () => (scroller.value as { $el?: HTMLElement } | null)?.$el;
    useEventListener(listElement, 'scroll', (event: Event) => {
        const root = event.currentTarget as HTMLElement;
        if (!root.isConnected) return;
        lastScrollActivityAt = Date.now();
        if (!holding) rest();
        attachedScrollTop = root.scrollTop;
        attachedAtBottom = root.scrollHeight - root.scrollTop - root.clientHeight <= 2;
    }, { passive: true });
    // Turn a phone sideways, or drag a window past the phone width, and the sidebar slides in from
    // the full width. For a moment the list is 0 px wide and the browser forgets how far it was
    // scrolled. So keep the place from when scrolling last rested, and hold it while the width changes.
    let place: ReturnType<typeof captureViewState>['scroll'] | undefined;
    let listWidth: number | undefined;
    let holding = false;
    let restTimer: ReturnType<typeof setTimeout> | undefined;
    function rest(delay = 120) {
        clearTimeout(restTimer);
        restTimer = setTimeout(() => {
            holding = false;
            const root = listElement();
            if (viewActive.value && root?.isConnected && root.clientWidth === listWidth) place = captureViewState().scroll;
        }, delay);
    }
    function letGo() {
        holding = false;
        clearTimeout(restTimer);
    }
    useResizeObserver(listElement, ([entry]) => {
        const root = entry?.target as HTMLElement | undefined;
        if (!viewActive.value || !root?.isConnected || root.clientWidth === listWidth) return;
        const first = listWidth === undefined;
        listWidth = root.clientWidth;
        if (first) return;
        holding = true;
        rest(250);
        if (!listWidth) return;
        // A list that never scrolled was showing its end.
        if (!place || place.mode === 'bottom') scroller.value?.scrollToBottom?.({ smooth: false });
        else void scroller.value?.restoreScrollState?.({
            ...place, anchors: place.anchors?.map(({ key, withinItem, fallbackIndex }) => ({ key, withinItem, index: fallbackIndex })),
        });
    });
    // Whoever scrolls in the meantime is right.
    for (const event of ['wheel', 'touchmove', 'pointerdown', 'keydown'] as const)
        useEventListener(listElement, event, () => { if (holding) { letGo(); rest(); } }, { passive: true });
    onBeforeUnmount(letGo);
    let scrollRestoreRevision = 0;
    const pendingScrollRestores = new Set<() => void>();
    const revealRestoringScroll = shallowRef<() => void>();
    function cancelScrollRestore() {
        scrollRestoreRevision++;
        for (const finish of pendingScrollRestores) finish();
        revealRestoringScroll.value?.();
        revealRestoringScroll.value = undefined;
    }
    watch([() => props.threadId, () => props.tabId, scrollContentKey], () => {
        historyNavigation.value = false;
        hasScrolledPastTop.value = false;
        keptViewRestored = false;
        retainedScroller = null;
        cancelScrollRestore();
        place = undefined;
        letGo();
    }, { flush: 'sync' });
    watch(viewActive, (active) => {
        if (!active) {
            cancelScrollRestore();
            retainedScroller = scroller.value;
        } else {
            // The tab pool leaves the virtualizer and its scroll position intact.
            keptViewRestored = retainedScroller !== null && retainedScroller === scroller.value;
            retainedScroller = null;
        }
    }, { flush: 'sync' });
    onBeforeUnmount(cancelScrollRestore);
    onDeactivated(() => {
        cancelScrollRestore();
        keptViewRestored = false;
        hiddenView = { threadId: props.threadId, tabId: props.tabId, top: attachedScrollTop, bottom: attachedAtBottom };
    });
    onActivated(async () => {
        cancelScrollRestore();
        const revision = scrollRestoreRevision;
        const view = hiddenView;
        hiddenView = null;
        if (!view || view.threadId !== props.threadId || view.tabId !== props.tabId) return;
        keptViewRestored = true;
        historyNavigation.value = !view.bottom;
        // Hide the list until it is back in place, so the top of the thread does
        // not flash while rows re-measure (activation runs before paint).
        const root = (scroller.value as { $el?: HTMLElement } | null)?.$el;
        if (!root) return;
        const previousVisibility = root.style.visibility;
        const restoringScroller = scroller.value;
        revealRestoringScroll.value = () => { root.style.visibility = previousVisibility; };
        root.style.visibility = 'hidden';
        const isCurrent = () => revision === scrollRestoreRevision
            && props.threadId === view.threadId && props.tabId === view.tabId
            && viewActive.value && root.isConnected && scroller.value === restoringScroller;
        try {
            await nextTick();
            if (view.bottom) {
                if (isCurrent()) restoringScroller?.scrollToBottom?.({ smooth: false });
                return;
            }
            // Retry until the list is tall enough to hold the position (≤ ~0.5s).
            for (let attempt = 0; attempt < 30 && isCurrent(); attempt++) {
                root.scrollTop = view.top;
                if (Math.abs(root.scrollTop - view.top) < 2) break;
                await new Promise(resolve => setTimeout(resolve, 16));
            }
        } finally {
            if (revision === scrollRestoreRevision) cancelScrollRestore();
        }
    });

    return {
        ...list, onScroll, bindScroller, scroller, captureViewState, restoreViewState,
        revealRestoringScroll, cancelScrollRestore, lastScrollActivity: () => lastScrollActivityAt,
        containerProps, inputWrapperProps, innerInputContainerProps,
    };
}
