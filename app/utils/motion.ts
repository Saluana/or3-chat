export function disclosureMotionDuration(): number {
    if (typeof document === 'undefined') return 0;
    const root = document.documentElement;
    if (root.dataset.motionResolved === 'reduced' ||
        (!root.hasAttribute('data-motion') && typeof window.matchMedia === 'function' &&
            window.matchMedia('(prefers-reduced-motion: reduce)').matches)) {
        return 0;
    }

    const duration = getComputedStyle(root).getPropertyValue('--app-motion-duration-medium').trim();
    const amount = Number.parseFloat(duration);
    if (!Number.isFinite(amount)) return 200;
    return Math.max(0, duration.endsWith('ms') ? amount : amount * 1000);
}

/** Scripted scrolling follows the same Reduced motion rule as transitions. */
export function motionScrollBehavior(): ScrollBehavior {
    return disclosureMotionDuration() > 0 ? 'smooth' : 'auto';
}

export function makeLeavingInert(element: Element): void {
    if (element instanceof HTMLElement) element.inert = true;
}

/** Keep a departing view in place on screen while its scroller moves to where the next view starts. */
export function holdLeavingView(element: Element): void {
    makeLeavingInert(element);
    if (!(element instanceof HTMLElement)) return;
    const { top } = element.getBoundingClientRect();
    // The scroller moves after this update and before the next paint.
    requestAnimationFrame(() => {
        const moved = top - element.getBoundingClientRect().top;
        if (moved) element.style.marginTop = `${moved / ((element as { currentCSSZoom?: number }).currentCSSZoom ?? 1)}px`;
    });
}

type Box = Pick<HTMLElement, 'offsetLeft' | 'offsetTop' | 'offsetWidth' | 'offsetHeight'>;
let siblingBoxes: WeakMap<Element, Box> | null = null;

/** Keep a departing keyed row at its old position while siblings reflow. */
export function holdLeavingPosition(element: Element): void {
    if (!(element instanceof HTMLElement)) return;
    makeLeavingInert(element);
    // Rows that leave in one update are held one after another. Measure every
    // sibling before the first leaves the flow, or later rows pile onto it.
    if (!siblingBoxes?.has(element)) {
        siblingBoxes ??= new WeakMap();
        for (const sibling of element.parentElement?.children ?? [element]) {
            if (!(sibling instanceof HTMLElement)) continue;
            const { offsetLeft, offsetTop, offsetWidth, offsetHeight } = sibling;
            siblingBoxes.set(sibling, { offsetLeft, offsetTop, offsetWidth, offsetHeight });
        }
        queueMicrotask(() => { siblingBoxes = null; });
    }
    const { offsetLeft, offsetTop, offsetWidth, offsetHeight } = siblingBoxes.get(element) ?? element;
    // Test and hidden layout trees have no box to preserve.
    if (!offsetWidth || !offsetHeight) return;
    Object.assign(element.style, {
        position: 'absolute',
        margin: '0',
        left: `${offsetLeft}px`,
        top: `${offsetTop}px`,
        width: `${offsetWidth}px`,
        height: `${offsetHeight}px`,
    });
}
