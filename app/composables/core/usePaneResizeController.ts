import { getCurrentScope, nextTick, onScopeDispose, ref, watch, type Ref } from 'vue';
import {
    useDebounceFn,
    useEventListener,
    useResizeObserver,
} from '@vueuse/core';

export function usePaneResizeController(options: {
    paneCount: () => number;
    paneWidths: Ref<number[]>;
    isMobile: Ref<boolean>;
    minPaneWidth: number;
    recalculateWidths: (width: number) => void;
    resize: (paneIndex: number, deltaX: number, persist: boolean) => void;
    persist: () => void;
}) {
    const paneContainerRef = ref<HTMLElement | null>(null);
    const isResizing = ref(false);
    let paneIndex: number | null = null;
    let pointerId: number | null = null;
    let pointerCaptureTarget: Element | null = null;
    let previousX = 0;
    let pendingFrame: number | null = null;
    let pendingDelta = 0;
    let scale: number | undefined;
    let disposed = false;

    const recalculate = useDebounceFn((width: number) => {
        if (!disposed && width > 0) {
            options.recalculateWidths(width);
        }
    }, 100);
    if (import.meta.client) {
        useResizeObserver(paneContainerRef, (entries) => {
            const entry = entries[0];
            scale = undefined;
            if (entry) recalculate(entry.contentRect.width);
        });
    }

    // Adding or closing a pane does not resize the container, so its resize
    // observer will not fire. Reconcile explicitly after the pane DOM updates.
    watch(
        options.paneCount,
        async (paneCount, previousPaneCount) => {
            if (paneCount === previousPaneCount) return;
            cancelResize();
            await nextTick();
            if (disposed) return;
            const containerWidth = paneContainerRef.value?.clientWidth ?? 0;
            if (containerWidth > 0) {
                options.recalculateWidths(containerWidth);
            }
        },
        { flush: 'post' }
    );

    function flushPendingResize(): void {
        if (paneIndex !== null && pendingDelta !== 0) {
            const container = paneContainerRef.value;
            if (scale === undefined) {
                const width = container?.clientWidth;
                scale = container && width ? container.getBoundingClientRect().width / width : 1;
            }
            options.resize(paneIndex, pendingDelta / (scale > 0 ? scale : 1), false);
            pendingDelta = 0;
        }
    }

    function onPaneResizeStart(
        event: PointerEvent,
        nextPaneIndex: number
    ): void {
        if (
            options.isMobile.value ||
            disposed ||
            isResizing.value ||
            event.button !== 0 ||
            event.isPrimary === false
        ) {
            return;
        }
        const captureTarget = event.currentTarget;
        if (
            captureTarget instanceof Element &&
            typeof captureTarget.setPointerCapture === 'function'
        ) {
            captureTarget.setPointerCapture(event.pointerId);
            pointerCaptureTarget = captureTarget;
        } else {
            pointerCaptureTarget = null;
        }
        paneIndex = nextPaneIndex;
        pointerId = event.pointerId;
        previousX = event.clientX;
        pendingDelta = 0;
        isResizing.value = true;
    }

    function onPaneResizeMove(event: PointerEvent): void {
        if (paneIndex === null || pointerId !== event.pointerId) return;
        // Coalesce viewport pixels before converting to CSS units.
        pendingDelta += event.clientX - previousX;
        previousX = event.clientX;
        if (pendingFrame !== null) return;
        pendingFrame = requestAnimationFrame(() => {
            flushPendingResize();
            pendingFrame = null;
        });
    }

    function onPaneResizeEnd(event: PointerEvent): void {
        if (pointerId !== event.pointerId) return;
        if (event.type === 'pointerup' && Number.isFinite(event.clientX)) {
            pendingDelta += event.clientX - previousX;
        }
        flushPendingResize();
        cancelResize();
        options.persist();
    }

    function cancelResize(): void {
        if (pendingFrame !== null) {
            cancelAnimationFrame(pendingFrame);
            pendingFrame = null;
        }
        pendingDelta = 0;
        if (
            pointerId !== null &&
            typeof pointerCaptureTarget?.hasPointerCapture === 'function' &&
            typeof pointerCaptureTarget.releasePointerCapture === 'function' &&
            pointerCaptureTarget.hasPointerCapture(pointerId)
        ) {
            pointerCaptureTarget.releasePointerCapture(pointerId);
        }
        scale = undefined;
        pointerCaptureTarget = null;
        pointerId = null;
        paneIndex = null;
        isResizing.value = false;
    }

    if (getCurrentScope()) onScopeDispose(() => {
        disposed = true;
        cancelResize();
    });

    // Keep the listeners stable for the composable's lifetime. Registering
    // only after `isResizing` changes can miss the terminating pointer event
    // in fast drags; the handlers themselves are no-ops unless a matching
    // pointer owns an active resize.
    if (typeof window !== 'undefined') {
        useEventListener(window, 'resize', () => { scale = undefined; });
        useEventListener(window, 'pointermove', onPaneResizeMove);
        useEventListener(window, 'pointerup', onPaneResizeEnd);
        useEventListener(window, 'pointercancel', onPaneResizeEnd);
    }

    function onPaneResizeKeydown(
        event: KeyboardEvent,
        targetPaneIndex: number
    ): void {
        if (options.isMobile.value) return;
        const currentWidth = options.paneWidths.value[targetPaneIndex];
        const nextWidth = options.paneWidths.value[targetPaneIndex + 1];
        const step = event.shiftKey ? 32 : 16;
        let delta = 0;

        if (event.key === 'ArrowLeft') delta = -step;
        else if (event.key === 'ArrowRight') delta = step;
        else if (event.key === 'Home' && currentWidth !== undefined) {
            delta = options.minPaneWidth - currentWidth;
        } else if (
            event.key === 'End' &&
            currentWidth !== undefined &&
            nextWidth !== undefined
        ) {
            delta = nextWidth - options.minPaneWidth;
        } else {
            return;
        }
        event.preventDefault();
        if (delta !== 0) options.resize(targetPaneIndex, delta, true);
    }

    return {
        paneContainerRef,
        isResizing,
        onPaneResizeStart,
        onPaneResizeKeydown,
    };
}
