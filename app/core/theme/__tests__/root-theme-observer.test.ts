import { expect, it, vi } from 'vitest';
import { observeRootTheme } from '../root-theme-observer';

it('shares one snapshot per frame and disconnects after the last subscriber', async () => {
    const root = document.documentElement;
    const observe = vi.spyOn(MutationObserver.prototype, 'observe');
    const disconnect = vi.spyOn(MutationObserver.prototype, 'disconnect');
    const read = vi.spyOn(globalThis, 'getComputedStyle');
    const frame = vi.fn((_callback: FrameRequestCallback) => 1);
    vi.stubGlobal('requestAnimationFrame', frame);
    const cancel = vi.fn();
    vi.stubGlobal('cancelAnimationFrame', cancel);
    const a = vi.fn(), b = vi.fn();
    const stopA = observeRootTheme(a);
    const stopB = observeRootTheme(b);
    try {
        expect(observe).toHaveBeenCalledOnce();
        expect(read).toHaveBeenCalledOnce();
        expect(a.mock.calls[0]![0]).toBe(b.mock.calls[0]![0]);
        root.dataset.theme = 'test';
        await Promise.resolve();
        root.style.setProperty('--md-border-radius-small', '2px');
        root.style.setProperty('--md-border-radius-large', '8px');
        await Promise.resolve();
        expect(frame).toHaveBeenCalledOnce();
        frame.mock.calls[0]![0](0);
        expect(read).toHaveBeenCalledTimes(2);
        expect(a).toHaveBeenCalledTimes(2);
        expect(b).toHaveBeenCalledTimes(2);
        expect(a.mock.calls[1]![0].card.tokens).toMatchObject({
            '--md-border-radius-small': '2px', '--md-border-radius-large': '8px',
        });
        root.dataset.theme = 'equivalent';
        await Promise.resolve();
        frame.mock.calls[1]![0](1);
        expect(a).toHaveBeenCalledTimes(2);
        stopA();
        expect(disconnect).not.toHaveBeenCalled();
        delete root.dataset.theme;
        await Promise.resolve();
        stopB();
        expect(disconnect).toHaveBeenCalledOnce();
        expect(cancel).toHaveBeenCalledWith(1);
    } finally {
        stopA();
        stopB();
        root.style.removeProperty('--md-border-radius-small');
        root.style.removeProperty('--md-border-radius-large');
        delete root.dataset.theme;
        vi.restoreAllMocks();
        vi.unstubAllGlobals();
    }
});
