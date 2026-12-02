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
