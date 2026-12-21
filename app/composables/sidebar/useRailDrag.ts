/**
 * Vertical drag and drop for the side rail, following the workspace tab bar:
 * a press becomes a drag only after the pointer travels a few pixels (mouse
 * and pen) or after a long press (touch, so a swipe still scrolls). Other
 * items slide aside to show where the dragged item will land, and the click
 * that ends a drag never activates the item.
 *
 * Library rows start an external drag with `startLibraryRailDrag`; dropping
 * on the rail pins the plugin at that position (or moves an existing pin).
 * Dropping elsewhere, Escape or a cancelled pointer leaves the rail unchanged.
 */
import { nextTick, onBeforeUnmount, onMounted, ref } from 'vue';
import { RAIL_SPACER } from './useRailLayout';

const MOUSE_THRESHOLD = 6;
const TOUCH_SLOP = 8;
const LONG_PRESS_MS = 380;
const SETTLE_MS = 180;
const SETTLE_EASING = 'cubic-bezier(0.2, 0, 0, 1)';
/** Drops this far right of the rail still count as on the rail. */
const RAIL_TOLERANCE = 24;

export interface RailDragOptions {
    /** Visible arrangement, including `RAIL_SPACER`. */
    keys: () => string[];
    element: (key: string) => HTMLElement | undefined;
    rail: () => HTMLElement | null;
    /** The scrollable top group. */
    topScroll: () => HTMLElement | null;
    footerScroll: () => HTMLElement | null;
    /** Applies a drop: `index` is the position within the arrangement without `key`. */
    commit: (key: string, index: number, external: boolean) => void;
}

interface Measured {
    top: number;
    height: number;
}

interface DragState {
    phase: 'pending' | 'dragging';
    pointerId: number;
    key: string;
    external: boolean;
    touch: boolean;
    owner: HTMLElement;
    ghostSource: HTMLElement;
    startX: number;
    startY: number;
    x: number;
    y: number;
    grabX: number;
    grabY: number;
    height: number;
    /** The rail button's on-screen box, shared by the ghost and the drop slot. */
    button: { width: number; height: number; centerX: number; radius: string };
    measured: Map<string, Measured>;
    scrollStart: number;
    scrollOffset: number;
    footerScrollStart: number;
    footerScrollOffset: number;
    footerContentHeight: number;
    footerLimit: number;
    scale: number;
    gap: number;
    destination: number | null;
}

type ExternalStarter = (event: PointerEvent, key: string, source: HTMLElement) => void;
let externalStarter: ExternalStarter | null = null;

/** Starts dragging a library row toward the rail. Mouse and pen only. */
export function startLibraryRailDrag(event: PointerEvent, key: string, source: HTMLElement): void {
    if (event.pointerType === 'touch' || event.button !== 0 || !event.isPrimary) return;
    externalStarter?.(event, key, source);
}

export function prefersReducedMotion(): boolean {
    return typeof window !== 'undefined' && typeof window.matchMedia === 'function' && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
}

export function useRailDrag(options: RailDragOptions) {
    const state = ref<DragState | null>(null);
    let ghost: HTMLElement | null = null;
    let ghostScale = 1;
    let longPress: ReturnType<typeof setTimeout> | null = null;
    let scrollFrame: number | null = null;
    let pointer: { x: number; y: number } | null = null;

    /**
     * Screen pixels per CSS pixel. The app shell renders under CSS zoom
     * (main.css), so measured rects are in screen pixels while inline styles
     * and transforms are in the element's zoomed CSS pixels.
     */
    function scaleOf(element: Element | null | undefined): number {
        if (!(element instanceof HTMLElement) || !element.offsetWidth) return 1;
        return ('currentCSSZoom' in element && typeof element.currentCSSZoom === 'number')
            ? element.currentCSSZoom : element.getBoundingClientRect().width / element.offsetWidth || 1;
    }
    const railScale = () => scaleOf(options.rail());

    function railButton(key: string, external: boolean): HTMLElement | null {
        const own = external ? null : options.element(key)?.querySelector<HTMLElement>('button');
        if (own) return own;
        for (const key of options.keys()) {
            const button = options.element(key)?.querySelector<HTMLElement>('[id^="btn-"]');
            if (button) return button;
        }
        return null;
    }

    const others = (s: DragState) => options.keys().filter((key) => key !== s.key);
    const origin = (s: DragState) => options.keys().indexOf(s.key);

    function measure(): Map<string, Measured> {
        const measured = new Map<string, Measured>();
        for (const key of options.keys()) {
            const rect = options.element(key)?.getBoundingClientRect();
            if (rect?.height) measured.set(key, { top: rect.top, height: rect.height });
        }
        return measured;
    }

    /** Current client top of a measured item. */
    function topOf(s: DragState, key: string, list: readonly string[]): number | undefined {
        const item = s.measured.get(key);
        if (!item) return undefined;
        const inTop = list.indexOf(key) < list.indexOf(RAIL_SPACER);
        return item.top - (inTop ? s.scrollOffset : s.footerScrollOffset);
    }

    function overRail(x: number, y: number): boolean {
        const rect = options.rail()?.getBoundingClientRect();
        return !!rect && x >= rect.left && x <= rect.right && y >= rect.top && y <= rect.bottom;
    }

    function destinationFor(s: DragState): number | null {
        if (!overRail(s.x, s.y)) return null;
        const list = others(s);
        const all = options.keys();
        const spacer = list.indexOf(RAIL_SPACER);
        const last = s.destination;
        // Measure against the resting rows. Animated siblings never move a
        // threshold underneath a stationary pointer. A small dead band allows
        // a hand to rest on a boundary without repeatedly switching slots.
        const crossed = (index: number, threshold: number) =>
            s.y >= threshold + (last === null ? 0 : index < last ? -3 : 3);
        const scroll = options.topScroll()?.getBoundingClientRect();
        const topEnd = list.slice(0, spacer).findLast(key => s.measured.has(key));
        const bottomStart = list.slice(spacer + 1).find(key => s.measured.has(key));
        const topEdge = topEnd
            ? Math.min(topOf(s, topEnd, all)! + s.measured.get(topEnd)!.height, scroll?.bottom ?? Infinity)
            : scroll?.top ?? 0;
        const bottomEdge = bottomStart ? topOf(s, bottomStart, all)! : options.rail()!.getBoundingClientRect().bottom;
        for (let index = 0; index < list.length; index++) {
            const key = list[index]!;
            const item = s.measured.get(key);
            if (key !== RAIL_SPACER && !item) continue;
            const threshold = key === RAIL_SPACER ? (topEdge + bottomEdge) / 2
                : topOf(s, key, all)! + item!.height / 2;
            if (index < spacer && scroll && s.y >= scroll.bottom) continue;
            if (!crossed(index, threshold)) return index;
        }
        return list.length;
    }

    /** Arrangement the drop would produce. */
    function preview(s: DragState): string[] {
        const list = others(s);
        const at = s.destination ?? (s.external ? -1 : origin(s));
        if (at < 0) return options.keys();
        list.splice(at, 0, s.key);
        return list;
    }

    function offset(s: DragState, list: readonly string[], key: string): number {
        const spacer = list.indexOf(RAIL_SPACER);
        const index = list.indexOf(key);
        const slot = (item: string) => {
            const height = item === s.key ? s.height : s.measured.get(item)?.height;
            return height ? height + s.gap : 0;
        };
        if (index < spacer) return list.slice(0, index).reduce((sum, item) => sum + slot(item), 0);
        const current = options.keys();
        const wasInFooter = current.indexOf(s.key) > current.indexOf(RAIL_SPACER);
        const willBeInFooter = list.indexOf(s.key) > spacer;
        const delta = (Number(willBeInFooter) - Number(wasInFooter)) * slot(s.key);
        // Once the footer reaches its height limit it grows downward inside
        // its scrollport. Account for the part that cannot grow upward.
        const overflow = (height: number) => Math.max(0, height - s.footerLimit);
        const growth = overflow(s.footerContentHeight + delta) - overflow(s.footerContentHeight);
        return growth - list.slice(index + 1).reduce((sum, item) => sum + slot(item), 0);
    }

    /** Inline style for a rail item while a drag is under way. */
    function itemStyle(key: string): Record<string, string> | undefined {
        const s = state.value;
        if (!s || s.phase !== 'dragging') return undefined;
        if (key === s.key) return { visibility: 'hidden' };
        const shift = (offset(s, preview(s), key) - offset(s, options.keys(), key)) / s.scale;
        return shift ? { transform: `translate3d(0, ${shift}px, 0)` } : undefined;
    }

    function isDragging(): boolean {
        return state.value?.phase === 'dragging';
    }

    /** Where the dragged item will land, relative to the rail, for the drop marker. */
    function dropSlot(): { top: number; left: number; size: number; radius: string } | null {
        const s = state.value;
        // Measure only while a drag is under way; this runs on every rail render.
        if (!s || s.phase !== 'dragging' || s.destination === null) return null;
        const rail = options.rail()?.getBoundingClientRect();
        if (!rail) return null;
        const all = options.keys();
        const list = preview(s);
        const spacer = all.indexOf(RAIL_SPACER);
        const measuredIn = (top: boolean) => all.filter((key, index) =>
            key !== RAIL_SPACER && s.measured.has(key) && (index < spacer) === top);
        let y: number;
        if (list.indexOf(s.key) < list.indexOf(RAIL_SPACER)) {
            const first = measuredIn(true)[0];
            const base = first ? topOf(s, first, all)! : (options.topScroll()?.getBoundingClientRect().top ?? rail.top);
            y = base + offset(s, list, s.key);
        } else {
            const last = measuredIn(false).at(-1);
            const item = last ? s.measured.get(last) : undefined;
            const anchor = item ? item.top + item.height - s.footerScrollOffset : rail.bottom;
            y = anchor + offset(s, list, s.key) - s.height;
        }
        // Centre a button-sized square in the item's slot.
        const scale = s.scale;
        const top = y + (s.height - s.button.height) / 2;
        return {
            top: (top - rail.top) / scale,
            left: (s.button.centerX - s.button.width / 2 - rail.left) / scale,
            size: s.button.width / scale,
            radius: s.button.radius,
        };
    }

    /** A rail-button-sized square that carries the dragged icon, portaled to the body. */
    function makeGhost(s: DragState): void {
        const source = s.external ? s.ghostSource : railButton(s.key, s.external) ?? s.ghostSource;
        const content = (source.querySelector('.app-icon, .iconify, img, svg') ?? source).cloneNode(true) as HTMLElement;
        content.querySelectorAll('[id]').forEach((node) => node.removeAttribute('id'));
        content.removeAttribute('id');
        const box = document.createElement('div');
        box.className = 'rail-drag-ghost';
        box.setAttribute('aria-hidden', 'true');
        box.append(content);
        document.body.append(box);
        ghost = box;
        Object.assign(box.style, { position: 'fixed', left: '0px', top: '0px', margin: '0', zIndex: '10000', pointerEvents: 'none' });
        ghostScale = scaleOf(document.body);
        const theme = getComputedStyle(options.rail()!);
        for (const token of ['--md-surface', '--md-on-surface', '--md-border-color', '--md-border-width']) {
            box.style.setProperty(token, theme.getPropertyValue(token));
        }
        Object.assign(box.style, {
            width: `${s.button.width / ghostScale}px`,
            height: `${s.button.height / ghostScale}px`,
            borderRadius: s.button.radius,
        });
        if (s.external) {
            s.grabX = s.button.width / 2;
            s.grabY = s.button.height / 2;
        } else {
            const rect = (railButton(s.key, s.external) ?? s.owner).getBoundingClientRect();
            s.grabX = s.startX - rect.left;
            s.grabY = s.startY - rect.top;
        }
    }

    function moveGhost(s: DragState): void {
        if (!ghost) return;
        ghost.style.left = `${(s.x - s.grabX) / ghostScale}px`;
        ghost.style.top = `${(s.y - s.grabY) / ghostScale}px`;
    }

    function begin(event: PointerEvent, key: string, owner: HTMLElement, ghostSource: HTMLElement, external: boolean): void {
        if (state.value) return;
        const rect = owner.getBoundingClientRect();
        const button = railButton(key, external);
        if (!button) return;
        const buttonRect = button.getBoundingClientRect();
        state.value = {
            phase: 'pending',
            pointerId: event.pointerId,
            key,
            external,
            touch: event.pointerType === 'touch',
            owner,
            ghostSource,
            startX: event.clientX,
            startY: event.clientY,
            x: event.clientX,
            y: event.clientY,
            grabX: event.clientX - rect.left,
            grabY: event.clientY - rect.top,
            height: rect.height,
            button: {
                width: button.offsetWidth * scaleOf(button.parentElement),
                height: button.offsetHeight * scaleOf(button.parentElement),
                centerX: buttonRect.left + buttonRect.width / 2,
                radius: getComputedStyle(button).borderRadius,
            },
            measured: new Map(),
            scrollStart: 0,
            scrollOffset: 0,
            footerScrollStart: 0,
            footerScrollOffset: 0,
            footerContentHeight: 0,
            footerLimit: Infinity,
            scale: railScale(),
            gap: 0,
            destination: null,
        };
        window.addEventListener('pointermove', onMove, { passive: false });
        window.addEventListener('pointerup', onUp);
        window.addEventListener('pointercancel', onCancel);
        window.addEventListener('keydown', onKey, true);
        window.addEventListener('blur', cancelDrag);
        window.addEventListener('resize', cancelDrag);
        if (state.value.touch) {
            longPress = setTimeout(() => {
                longPress = null;
                if (state.value?.phase === 'pending') startDragging(state.value);
            }, LONG_PRESS_MS);
        }
    }

    function startDragging(s: DragState): void {
        const sample = options.keys().map(options.element).find((element) => element);
        s.measured = measure();
        if (sample?.parentElement) s.gap = parseFloat(getComputedStyle(sample.parentElement).rowGap) * s.scale || 0;
        s.scrollStart = options.topScroll()?.scrollTop ?? 0;
        const footer = options.footerScroll();
        if (footer) {
            s.footerScrollStart = footer.scrollTop;
            s.footerContentHeight = footer.scrollHeight * s.scale;
            const limit = getComputedStyle(footer).maxHeight;
            s.footerLimit = limit.endsWith('%')
                ? options.rail()!.getBoundingClientRect().height * parseFloat(limit) / 100
                : parseFloat(limit) * s.scale;
        }
        if (s.external) {
            s.height = sample?.getBoundingClientRect().height ?? 44;
            // Moving an existing pin from the library behaves like a reorder.
            const existing = s.measured.get(s.key);
            if (existing) s.height = existing.height;
        }
        try {
            s.owner.setPointerCapture(s.pointerId);
        } catch {
            // The pointer may already be released.
        }
        if (s.touch) window.addEventListener('touchmove', blockTouchScroll, { passive: false });
        guardClick(s.pointerId);
        s.phase = 'dragging';
        makeGhost(s);
        s.destination = destinationFor(s);
        moveGhost(s);
        startAutoScroll();
    }

    function onMove(event: PointerEvent): void {
        const s = state.value;
        if (!s || event.pointerId !== s.pointerId) return;
        if (s.phase === 'dragging') {
            pointer = { x: event.clientX, y: event.clientY };
            event.preventDefault();
            return;
        }
        s.x = event.clientX;
        s.y = event.clientY;
        const travel = Math.hypot(s.x - s.startX, s.y - s.startY);
        if (s.touch) {
            if (travel > TOUCH_SLOP) cancelDrag();
            return;
        }
        if (travel < MOUSE_THRESHOLD) return;
        startDragging(s);
        event.preventDefault();
    }

    function onUp(event: PointerEvent): void {
        const s = state.value;
        if (!s || event.pointerId !== s.pointerId) return;
        if (s.phase !== 'dragging') {
            stop();
            return;
        }
        s.x = event.clientX;
        s.y = event.clientY;
        syncScroll(s);
        const destination = destinationFor(s);
        if (destination === null) {
            cancelDrag();
            return;
        }
        settle(() => options.commit(s.key, destination, s.external && !s.measured.has(s.key)), s.key);
    }

    function onCancel(event: PointerEvent): void {
        if (state.value && event.pointerId === state.value.pointerId) cancelDrag();
    }

    function onKey(event: KeyboardEvent): void {
        if (event.key !== 'Escape' || !state.value) return;
        event.preventDefault();
        event.stopPropagation();
        cancelDrag();
    }

    function blockTouchScroll(event: TouchEvent): void {
        if (event.cancelable) event.preventDefault();
    }

    // Escape can end the drag well before pointerup. Ignore the click from
    // that same gesture, even then, and clear the guard on the next press.
    function guardClick(pointerId: number): void {
        const clear = () => {
            window.removeEventListener('click', swallow, true);
            window.removeEventListener('pointerdown', clear, true);
        };
        const swallow = (event: MouseEvent) => {
            if (!event.detail || (event instanceof PointerEvent && event.pointerId !== pointerId)) return;
            clear();
            event.preventDefault();
            event.stopImmediatePropagation();
        };
        window.addEventListener('click', swallow, true);
        window.addEventListener('pointerdown', clear, { capture: true, once: true });
    }

    function cancelDrag(): void {
        const s = state.value;
        if (!s) return;
        if (s.phase !== 'dragging') {
            stop();
            return;
        }
        settle(() => {}, s.external && !s.measured.has(s.key) ? null : s.key);
    }

    function stop(): void {
        const s = state.value;
        if (longPress) clearTimeout(longPress);
        longPress = null;
        if (scrollFrame !== null) cancelAnimationFrame(scrollFrame);
        scrollFrame = null;
        pointer = null;
        if (s) {
            try {
                s.owner.releasePointerCapture(s.pointerId);
            } catch {
                // Already released.
            }
        }
        state.value = null;
        window.removeEventListener('pointermove', onMove);
        window.removeEventListener('pointerup', onUp);
        window.removeEventListener('pointercancel', onCancel);
        window.removeEventListener('keydown', onKey, true);
        window.removeEventListener('blur', cancelDrag);
        window.removeEventListener('resize', cancelDrag);
        window.removeEventListener('touchmove', blockTouchScroll);
    }

    /**
     * Runs `change`, ends the drag, and animates every item from where it was
     * drawn to where it now sits. `landing` takes its start from the ghost.
     */
    function settle(change: () => void, landing: string | null): void {
        const before = new Map<string, DOMRect>();
        for (const key of options.keys()) {
            const rect = options.element(key)?.getBoundingClientRect();
            if (rect) before.set(key, rect);
        }
        const flying = ghost;
        ghost = null;
        if (flying && landing) before.set(landing, flying.getBoundingClientRect());
        change();
        stop();
        void nextTick(() => {
            const animate = !prefersReducedMotion();
            const scale = railScale();
            const animations: Array<() => void> = [];
            for (const key of options.keys()) {
                const element = options.element(key);
                const from = before.get(key);
                if (!element || !from || !animate) continue;
                const to = element.getBoundingClientRect();
                const dx = (from.left - to.left) / scale;
                const dy = (from.top - to.top) / scale;
                if (Math.abs(dx) < 0.5 && Math.abs(dy) < 0.5) continue;
                animations.push(() => element.animate(
                    [{ transform: `translate(${dx}px, ${dy}px)` }, { transform: 'none' }],
                    { duration: SETTLE_MS, easing: SETTLE_EASING }
                ));
            }
            for (const animateItem of animations) animateItem();
            if (!flying) return;
            if (landing || !animate) {
                flying.remove();
                return;
            }
            flying.animate([{ opacity: 1 }, { opacity: 0 }], { duration: SETTLE_MS }).finished.finally(() => flying.remove());
        });
    }

    function syncScroll(s: DragState) {
        const offset = ((options.topScroll()?.scrollTop ?? 0) - s.scrollStart) * s.scale;
        const footerOffset = ((options.footerScroll()?.scrollTop ?? 0) - s.footerScrollStart) * s.scale;
        if (offset === s.scrollOffset && footerOffset === s.footerScrollOffset) return false;
        s.scrollOffset = offset;
        s.footerScrollOffset = footerOffset;
        return true;
    }

    function startAutoScroll(): void {
        const frame = () => {
            const s = state.value;
            if (!s || s.phase !== 'dragging') {
                scrollFrame = null;
                return;
            }
            const moved = pointer;
            pointer = null;
            if (moved) {
                s.x = moved.x;
                s.y = moved.y;
            }
            if (syncScroll(s) || moved) s.destination = destinationFor(s);
            const top = options.topScroll();
            const footer = options.footerScroll();
            const scroll = footer && s.y >= footer.getBoundingClientRect().top ? footer : top;
            if (!scroll) {
                if (moved) moveGhost(s);
                scrollFrame = requestAnimationFrame(frame);
                return;
            }
            const rect = scroll.getBoundingClientRect();
            const edge = 36;
            const inside = s.x >= rect.left - RAIL_TOLERANCE && s.x <= rect.right + RAIL_TOLERANCE;
            const up = rect.top + edge - s.y;
            const down = s.y - (rect.bottom - edge);
            const velocity = !inside ? 0 : up > 0 && s.y >= rect.top - edge ? -14 * Math.min(1, up / edge) ** 2
                : down > 0 && s.y <= rect.bottom + edge ? 14 * Math.min(1, down / edge) ** 2 : 0;
            const nextScroll = velocity ? scroll.scrollTop + velocity : undefined;
            if (moved) moveGhost(s);
            if (nextScroll !== undefined) scroll.scrollTop = nextScroll;
            scrollFrame = requestAnimationFrame(frame);
        };
        scrollFrame ??= requestAnimationFrame(frame);
    }

    /** Pointer down on a rail item. Interactive popovers inside still open on click. */
    function onItemPointerDown(event: PointerEvent, key: string): void {
        if (event.button !== 0 || !event.isPrimary || !(event.currentTarget instanceof HTMLElement)) return;
        begin(event, key, event.currentTarget, event.currentTarget, false);
    }

    onMounted(() => {
        externalStarter = (event, key, source) => begin(event, key, source, source, true);
    });
    onBeforeUnmount(() => {
        externalStarter = null;
        stop();
        ghost?.remove();
        ghost = null;
    });

    return { state, isDragging, itemStyle, dropSlot, onItemPointerDown, settle, cancelDrag };
}
