import { afterEach, expect, it, vi } from 'vitest';
import { prefetchWhenIdle } from '../prefetch-when-idle';

afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
});

it('starts the first batch after paint and continues after a failed import', async () => {
    vi.useFakeTimers();
    let paint!: FrameRequestCallback;
    vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => { paint = callback; });
    const idle = vi.fn((callback: () => void) => callback());
    vi.stubGlobal('requestIdleCallback', idle);
    const first = vi.fn().mockRejectedValue(new Error('Offline'));
    const second = vi.fn().mockResolvedValue(undefined);
    prefetchWhenIdle([first, second]);
    paint(0);
    expect(first).not.toHaveBeenCalled();
    await vi.runAllTimersAsync();
    expect(first).toHaveBeenCalledOnce();
    expect(idle).toHaveBeenCalledWith(expect.any(Function), { timeout: 300 });
    expect(second).toHaveBeenCalledOnce();
});

it.each([{ saveData: true }, { effectiveType: 'slow-2g' }])('skips constrained connections %o', connection => {
    vi.stubGlobal('navigator', { connection });
    const frame = vi.fn();
    vi.stubGlobal('requestAnimationFrame', frame);
    prefetchWhenIdle([vi.fn()]);
    expect(frame).not.toHaveBeenCalled();
});
