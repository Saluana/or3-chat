import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createThemeBehaviorHost, sourceThemeBehaviorModules } from '../../_shared/theme-behavior';

describe('Material press feedback', () => {
    const host = createThemeBehaviorHost(sourceThemeBehaviorModules);
    let button: HTMLButtonElement;

    beforeEach(async () => {
        button = document.createElement('button');
        button.dataset.slot = 'base';
        document.body.append(button);
        await host.activate('material', 'material', './behavior.ts');
        vi.useFakeTimers();
    });

    afterEach(() => {
        host.deactivate();
        button.remove();
        vi.useRealTimers();
    });

    function pointer(type: string, clientX = 0, clientY = 0) {
        button.dispatchEvent(new PointerEvent(type, {
            bubbles: true, pointerId: 1, button: 0, clientX, clientY,
        }));
    }

    it.each([0.8, 1, 1.2])('keeps the ripple at the pointer at %s interface scale', (zoom) => {
        button.getBoundingClientRect = () => new DOMRect(20, 10, 200 * zoom, 40 * zoom);
        pointer('pointerdown', 20 + 150 * zoom, 10 + 10 * zoom);
        expect(button.style.getPropertyValue('--m3-ripple-x')).toBe('75%');
        expect(button.style.getPropertyValue('--m3-ripple-y')).toBe('25%');
    });

    it('starts presses on the extended touch target at the visible edge', () => {
        button.getBoundingClientRect = () => new DOMRect(20, 10, 40, 40);
        pointer('pointerdown', 18, 53);
        expect(button.style.getPropertyValue('--m3-ripple-x')).toBe('0%');
        expect(button.style.getPropertyValue('--m3-ripple-y')).toBe('100%');
    });

    it('skips layout reads for disabled controls and reduced motion', () => {
        const measure = vi.spyOn(button, 'getBoundingClientRect');
        const root = document.documentElement;
        const previous = root.dataset.motionResolved;
        try {
            button.disabled = true;
            pointer('pointerdown');
            button.disabled = false;
            button.setAttribute('aria-disabled', 'true');
            pointer('pointerdown');
            button.removeAttribute('aria-disabled');
            root.dataset.motionResolved = 'reduced';
            pointer('pointerdown');
            expect(measure).not.toHaveBeenCalled();
            expect(button.hasAttribute('data-m3-rippling')).toBe(false);
        } finally {
            if (previous === undefined) delete root.dataset.motionResolved;
            else root.dataset.motionResolved = previous;
            measure.mockRestore();
        }
    });

    it('keeps the newer press when the first pointer lifts and clears it on theme change', async () => {
        pointer('pointerdown');
        button.dispatchEvent(new PointerEvent('pointerdown', { pointerId: 2, bubbles: true }));
        pointer('pointerup');
        vi.advanceTimersByTime(600);
        expect(button.hasAttribute('data-m3-rippling')).toBe(true);
        expect(button.hasAttribute('data-m3-pressed')).toBe(true);
        await host.activate('carbon', 'carbon');
        expect(button.hasAttribute('data-m3-pressed')).toBe(false);
        expect(button.hasAttribute('data-m3-rippling')).toBe(false);
        expect(button.style.getPropertyValue('--m3-ripple-x')).toBe('');
    });

    it.each(['pointerup', 'pointercancel', 'blur'])('releases an interrupted press on %s', (event) => {
        pointer('pointerdown');
        if (event === 'blur') {
            window.dispatchEvent(new FocusEvent('blur'));
        } else {
            button.addEventListener(event, e => e.stopPropagation(), { once: true });
            pointer(event);
        }
        expect(button.hasAttribute('data-m3-pressed')).toBe(true);
        vi.advanceTimersByTime(200);
        expect(button.hasAttribute('data-m3-pressed')).toBe(false);
        vi.advanceTimersByTime(300);
        expect(button.hasAttribute('data-m3-rippling')).toBe(false);
        expect(button.style.getPropertyValue('--m3-ripple-x')).toBe('');
    });
});
