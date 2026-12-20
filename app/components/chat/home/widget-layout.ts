// The placeholder and first grid projection need to agree before measurement.
export const initialWidgetHeight = 112;

type WidgetColors = { color: string; primary: string; scheme: string };
const palettes = new Map<Element, WidgetColors>();
const subscribers = new Set<() => void>();
let observer: MutationObserver | undefined;

export function observeWidgetColors(sync: () => void) {
    if (!observer) {
        observer = new MutationObserver(() => {
            for (const update of subscribers) update();
        });
        observer.observe(document.documentElement, { attributes: true });
    }
    subscribers.add(sync);
    return () => {
        subscribers.delete(sync);
        if (!subscribers.size) {
            observer?.disconnect();
            observer = undefined;
        }
    };
}

// All frames mounted in one Home inherit its theme. Keep the cache only for
// this batch of reads, so theme/class changes cannot reuse stale colors.
export function widgetColors(frame: HTMLIFrameElement): WidgetColors {
    const home = frame.closest('.workspace-chat-home');
    const scope = home
        ? frame.closest('.workspace-chat-home, [data-theme], [style*="color"], [style*="--md-primary"]')!
        : frame;
    const cached = palettes.get(scope);
    if (cached) return cached;
    const style = getComputedStyle(frame);
    const colors = {
        color: style.color,
        primary: style.getPropertyValue('--md-primary'),
        scheme: style.colorScheme === 'dark' ? 'dark' : 'light',
    };
    if (!palettes.size) queueMicrotask(() => palettes.clear());
    palettes.set(scope, colors);
    return colors;
}
