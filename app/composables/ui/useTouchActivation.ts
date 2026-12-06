/**
 * Activate a touch button on release when an iOS overlay can move between
 * touchstart and the synthesized click (for example when the keyboard blurs).
 * Keep normal click semantics for mouse, keyboard, and assistive technology.
 */
export function useTouchActivation<T>(activate: (value: T) => void) {
    const threshold = 12;
    let tap: { id: number; x: number; y: number; target: EventTarget | null } | undefined;

    const moved = (touch: Touch, start: NonNullable<typeof tap>) =>
        Math.hypot(touch.clientX - start.x, touch.clientY - start.y) > threshold;

    return {
        onTouchstart(event: TouchEvent) {
            const touch = event.changedTouches.item(0);
            tap = event.touches.length === 1 && touch
                ? { id: touch.identifier, x: touch.clientX, y: touch.clientY, target: event.currentTarget }
                : undefined;
        },
        onTouchmove(event: TouchEvent) {
            if (!tap) return;
            const touch = event.touches.item(0);
            if (event.touches.length !== 1 || !touch || touch.identifier !== tap.id || moved(touch, tap)) {
                tap = undefined;
            }
        },
        onTouchcancel() {
            tap = undefined;
        },
        onTouchend(event: TouchEvent, value: T) {
            const start = tap;
            tap = undefined;
            if (!start || event.currentTarget !== start.target || event.touches.length || !event.cancelable || event.defaultPrevented) return;
            if (start.target instanceof HTMLElement && start.target.matches(':disabled, [aria-disabled="true"]')) return;
            const touch = event.changedTouches.item(0);
            if (!touch || touch.identifier !== start.id || moved(touch, start)) return;
            // Native iOS suppresses mouse/click synthesis when touchend is canceled.
            event.preventDefault();
            activate(value);
        },
    };
}
