export function disclosureMotionDuration(): number {
    if (typeof document === 'undefined') return 0;
    const root = document.documentElement;
    if (root.dataset.motionResolved === 'reduced' ||
        (!root.hasAttribute('data-motion') && window.matchMedia?.('(prefers-reduced-motion: reduce)').matches)) {
        return 0;
    }

    const duration = getComputedStyle(root).getPropertyValue('--app-motion-duration-medium').trim();
    const amount = Number.parseFloat(duration);
    if (!Number.isFinite(amount)) return 200;
    return Math.max(0, duration.endsWith('ms') ? amount : amount * 1000);
}

export function makeLeavingInert(element: Element): void {
    if (element instanceof HTMLElement) element.inert = true;
}

/** Keep a departing keyed row at its old position while siblings reflow. */
export function holdLeavingPosition(element: Element): void {
    if (!(element instanceof HTMLElement)) return;
    makeLeavingInert(element);
    const { offsetLeft, offsetTop, offsetWidth, offsetHeight } = element;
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
