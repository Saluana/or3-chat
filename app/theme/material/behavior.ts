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

// Pointer coordinates and the bounding box are both in viewport pixels.
// Fractions keep the ripple under the pointer at any interface scale, even
// during a transform. Extended touch targets can land outside the paint.
function rippleOrigin(offset: number, size: number): string {
    if (size <= 0) return '50%';
    return `${Math.max(0, Math.min(100, (offset / size) * 100))}%`;
}

export default defineThemeBehavior({
    setup({ root, signal, onCleanup, prefersReducedMotion }) {
        const style = getComputedStyle(root);
        const minPress = durationToken(style, '--md-sys-motion-duration-short4', 200);
        const releaseFade = durationToken(style, '--md-sys-motion-duration-medium2', 300);
        const pending = new Map<HTMLElement, number | undefined>();
        const activePresses = new Map<HTMLElement, { pointerId: number; pressedAt: number }>();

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

        // Listen once per activation. Capture releases before menu or drag
        // handlers stop propagation. A window switch can swallow pointerup.
        const end = (event: PointerEvent | FocusEvent) => {
            if (!activePresses.size) return;
            for (const [target, press] of activePresses) {
                if ('pointerId' in event && event.pointerId !== press.pointerId) continue;
                activePresses.delete(target);
                release(target, press.pressedAt);
            }
        };
        window.addEventListener('pointerup', end, { capture: true, signal });
        window.addEventListener('pointercancel', end, { capture: true, signal });
        window.addEventListener('blur', end, { signal });

        root.addEventListener(
            'pointerdown',
            (event) => {
                clearTabFocus();
                if (event.button !== 0 || prefersReducedMotion()) return;
                const target = event.target instanceof Element ? event.target.closest(RIPPLE_TARGETS) : null;
                if (!(target instanceof HTMLElement) || !root.contains(target)) return;
                if (target.matches(':disabled, [aria-disabled="true"]')) return;

                const rect = target.getBoundingClientRect();
                const wasPressed = target.hasAttribute('data-m3-pressed');
                window.clearTimeout(pending.get(target));
                pending.set(target, undefined);
                activePresses.set(target, {
                    pointerId: event.pointerId,
                    pressedAt: performance.now(),
                });
                target.style.setProperty(
                    '--m3-ripple-x',
                    rippleOrigin(event.clientX - rect.left, rect.width)
                );
                target.style.setProperty(
                    '--m3-ripple-y',
                    rippleOrigin(event.clientY - rect.top, rect.height)
                );
                target.setAttribute('data-m3-rippling', '');
                if (wasPressed) {
                    target.removeAttribute('data-m3-pressed');
                    requestAnimationFrame(() => {
                        if (activePresses.has(target)) target.setAttribute('data-m3-pressed', '');
                    });
                } else {
                    target.setAttribute('data-m3-pressed', '');
                }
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
