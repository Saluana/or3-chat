/**
 * Material 3 interaction feedback.
 *
 * The ripple itself is CSS (styles.css, "State layers and ripple"): a radial
 * gradient in the content color that grows to the farthest corner. This
 * behavior adds what CSS cannot know:
 *
 * - where the pointer landed, as `--m3-ripple-x` / `--m3-ripple-y` on the
 *   pressed element, so the ripple radiates from that point;
 * - a minimum press duration (`data-m3-pressed`), so a quick tap still shows
 *   the ripple expanding before it fades, as M3 specifies.
 *
 * Keyboard activation and reduced motion keep the centred CSS fallback.
 */
import { defineThemeBehavior } from '../_shared/theme-behavior';

/** Elements that draw the M3 state layer; must match styles.css. */
export const RIPPLE_TARGETS = [
    "[data-slot='base']:is(button, a)",
    '.page-link-btn',
    '.unified-sb-item > button:first-child',
    '.workspace-tab',
    '.chat-empty-action',
    '.home-gallery .gallery-item',
].join(', ');

/** Reads a duration token (`225ms`, `0.3s`) from the root, so timers follow styles.css. */
function durationToken(style: CSSStyleDeclaration, name: string, fallbackMs: number): number {
    const value = style.getPropertyValue(name).trim();
    const match = /^(\d*\.?\d+)(ms|s)$/.exec(value);
    if (!match) return fallbackMs;
    return Number(match[1]) * (match[2] === 's' ? 1000 : 1);
}

export default defineThemeBehavior({
    setup({ root, signal, onCleanup, prefersReducedMotion }) {
        const style = getComputedStyle(root);
        const minPress = durationToken(style, '--md-sys-motion-duration-short4', 200);
        const releaseFade = durationToken(style, '--md-sys-motion-duration-medium2', 300);
        const pending = new Map<HTMLElement, number | undefined>();
        const activePresses = new Set<HTMLElement>();

        // Contenteditable matches :focus-visible even after a click. Show the
        // composer ring on Tab navigation, then let the caret take over on edit.
        const clearTabFocus = () => root.removeAttribute('data-m3-tab-focus');
        root.addEventListener('keydown', (event) => {
            if (event.key === 'Tab') root.setAttribute('data-m3-tab-focus', '');
        }, { capture: true, signal });
        root.addEventListener('input', clearTabFocus, { capture: true, signal });
        onCleanup(clearTabFocus);

        const clearOrigin = (element: HTMLElement) => {
            element.removeAttribute('data-m3-pressed');
            element.removeAttribute('data-m3-rippling');
            element.style.removeProperty('--m3-ripple-x');
            element.style.removeProperty('--m3-ripple-y');
        };

        const release = (element: HTMLElement, pressedAt: number) => {
            // md.sys.motion.duration.short4 is the shortest press the ripple
            // shows for; medium2 is the release fade, after which the origin resets.
            const hold = Math.max(0, minPress - (performance.now() - pressedAt));
            window.clearTimeout(pending.get(element));
            pending.set(
                element,
                window.setTimeout(() => {
                    element.removeAttribute('data-m3-pressed');
                    pending.set(
                        element,
                        window.setTimeout(() => {
                            pending.delete(element);
                            clearOrigin(element);
                        }, releaseFade)
                    );
                }, hold)
            );
        };

        root.addEventListener(
            'pointerdown',
            (event) => {
                clearTabFocus();
                if (event.button !== 0 || prefersReducedMotion()) return;
                const target = (event.target as Element | null)?.closest?.(RIPPLE_TARGETS);
                if (!(target instanceof HTMLElement) || !root.contains(target)) return;
                if (target.matches(':disabled, [aria-disabled="true"]')) return;

                const rect = target.getBoundingClientRect();
                const wasPressed = target.hasAttribute('data-m3-pressed');
                window.clearTimeout(pending.get(target));
                pending.set(target, undefined);
                activePresses.add(target);
                target.style.setProperty('--m3-ripple-x', `${event.clientX - rect.left}px`);
                target.style.setProperty('--m3-ripple-y', `${event.clientY - rect.top}px`);
                target.setAttribute('data-m3-rippling', '');
                if (wasPressed) {
                    target.removeAttribute('data-m3-pressed');
                    requestAnimationFrame(() => {
                        if (activePresses.has(target)) target.setAttribute('data-m3-pressed', '');
                    });
                } else {
                    target.setAttribute('data-m3-pressed', '');
                }

                const pressedAt = performance.now();
                const end = (endEvent: PointerEvent) => {
                    if (endEvent.pointerId !== event.pointerId) return;
                    window.removeEventListener('pointerup', end);
                    window.removeEventListener('pointercancel', end);
                    activePresses.delete(target);
                    release(target, pressedAt);
                };
                window.addEventListener('pointerup', end, { signal });
                window.addEventListener('pointercancel', end, { signal });
            },
            { capture: true, passive: true, signal }
        );

        onCleanup(() => {
            for (const [element, timer] of pending) {
                window.clearTimeout(timer);
                clearOrigin(element);
            }
            pending.clear();
            activePresses.clear();
        });
    },
});
