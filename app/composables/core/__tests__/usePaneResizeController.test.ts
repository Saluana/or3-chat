import { effectScope, nextTick, ref } from 'vue';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { usePaneResizeController } from '../usePaneResizeController';

describe('usePaneResizeController', () => {
    const scopes: ReturnType<typeof effectScope>[] = [];

    // Pointer capture requires a connected target in browsers and jsdom 31.3.
    const targets: HTMLElement[] = [];
    function createTarget() {
        const target = document.body.appendChild(document.createElement('div'));
        targets.push(target);
        return target;
    }

    afterEach(() => {
        for (const scope of scopes.splice(0)) scope.stop();
        for (const target of targets.splice(0)) target.remove();
        vi.restoreAllMocks();
    });

    // Deferred movement belongs to the original pane arrangement and owner.
    it.each(['dispose', 'pane-change'] as const)('cancels a queued drag on %s', async (operation) => {
        const frames = new Map<number, FrameRequestCallback>();
        vi.spyOn(window, 'requestAnimationFrame').mockImplementation(callback => { frames.set(1, callback); return 1; });
        vi.spyOn(window, 'cancelAnimationFrame').mockImplementation(id => { frames.delete(id); });
        const scope = effectScope(); scopes.push(scope);
        const paneCount = ref(3);
        const resize = vi.fn();
        const controller = scope.run(() => usePaneResizeController({
            paneCount: () => paneCount.value, paneWidths: ref([400, 400, 400]), isMobile: ref(false),
            minPaneWidth: 280, recalculateWidths: vi.fn(), resize, persist: vi.fn(),
        }))!;
        controller.onPaneResizeStart({ button: 0, isPrimary: true, pointerId: 1, clientX: 100,
            currentTarget: createTarget() } as unknown as PointerEvent, 0);
        const move = new Event('pointermove');
        Object.defineProperties(move, { pointerId: { value: 1 }, clientX: { value: 120 } });
        window.dispatchEvent(move);
        if (operation === 'dispose') scope.stop();
        else { paneCount.value = 2; await nextTick(); }
        for (const frame of frames.values()) frame(1);
        expect(resize).not.toHaveBeenCalled();
        expect(controller.isResizing.value).toBe(false);
    });

    it('recalculates from the container when the pane count changes', async () => {
        const paneCount = ref(1);
        const recalculateWidths = vi.fn();
        const scope = effectScope();
        scopes.push(scope);

        const controller = scope.run(() =>
            usePaneResizeController({
                paneCount: () => paneCount.value,
                paneWidths: ref([800]),
                isMobile: ref(false),
                minPaneWidth: 280,
                recalculateWidths,
                resize: vi.fn(),
                persist: vi.fn(),
            })
        );
        expect(controller).toBeDefined();
        controller!.paneContainerRef.value = {
            clientWidth: 1600,
        } as HTMLElement;

        paneCount.value = 2;
        await nextTick();
        await nextTick();

        expect(recalculateWidths).toHaveBeenCalledWith(1600);
    });

    it('only completes the primary pointer interaction that started the resize', () => {
        const scope = effectScope();
        scopes.push(scope);
        const persist = vi.fn();
        const controller = scope.run(() =>
            usePaneResizeController({
                paneCount: () => 2,
                paneWidths: ref([400, 400]),
                isMobile: ref(false),
                minPaneWidth: 280,
                recalculateWidths: vi.fn(),
                resize: vi.fn(),
                persist,
            })
        )!;
        const target = createTarget();

        controller.onPaneResizeStart(
            {
                button: 2,
                isPrimary: true,
                pointerId: 1,
                clientX: 100,
                currentTarget: target,
            } as unknown as PointerEvent,
            0
        );
        expect(controller.isResizing.value).toBe(false);

        controller.onPaneResizeStart(
            {
                button: 0,
                isPrimary: true,
                pointerId: 1,
                clientX: 100,
                currentTarget: target,
            } as unknown as PointerEvent,
            0
        );
        expect(controller.isResizing.value).toBe(true);

        const otherPointerUp = new Event('pointerup') as PointerEvent;
        Object.defineProperty(otherPointerUp, 'pointerId', { value: 2 });
        window.dispatchEvent(otherPointerUp);
        expect(controller.isResizing.value).toBe(true);
        expect(persist).not.toHaveBeenCalled();

        const matchingPointerUp = new Event('pointerup') as PointerEvent;
        Object.defineProperty(matchingPointerUp, 'pointerId', { value: 1 });
        window.dispatchEvent(matchingPointerUp);
        expect(controller.isResizing.value).toBe(false);
        expect(persist).toHaveBeenCalledTimes(1);
    });

    it('converts pointer movement to pane units when the interface is zoomed', () => {
        const scope = effectScope();
        scopes.push(scope);
        const resize = vi.fn();
        const controller = scope.run(() => usePaneResizeController({
            paneCount: () => 2,
            paneWidths: ref([400, 400]),
            isMobile: ref(false),
            minPaneWidth: 280,
            recalculateWidths: vi.fn(),
            resize,
            persist: vi.fn(),
        }))!;
        const container = createTarget();
        Object.defineProperty(container, 'clientWidth', { value: 1000 });
        vi.spyOn(container, 'getBoundingClientRect').mockReturnValue({ width: 900 } as DOMRect);
        controller.paneContainerRef.value = container;
        controller.onPaneResizeStart({ button: 0, isPrimary: true, pointerId: 1, clientX: 100, currentTarget: container } as unknown as PointerEvent, 0);
        const move = new Event('pointermove') as PointerEvent;
        Object.defineProperties(move, { pointerId: { value: 1 }, clientX: { value: 190 } });
        window.dispatchEvent(move);
        const up = new Event('pointerup') as PointerEvent;
        Object.defineProperty(up, 'pointerId', { value: 1 });
        window.dispatchEvent(up);
        expect(resize).toHaveBeenCalledWith(0, 100, false);
    });
});
