import { afterEach, expect, it, vi } from 'vitest';
import { yieldToMain } from '../yield-to-main';

afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
});

it('uses the native scheduler with its receiver', async () => {
    const scheduler = { yield: vi.fn(async function (this: unknown) { expect(this).toBe(scheduler); }) };
    vi.stubGlobal('scheduler', scheduler);
    await yieldToMain();
    expect(scheduler.yield).toHaveBeenCalledOnce();
});

it('waits for a fresh task without scheduler.yield', async () => {
    vi.useFakeTimers();
    vi.stubGlobal('scheduler', undefined);
    const done = vi.fn();
    const result = yieldToMain().then(done);
    await Promise.resolve();
    expect(done).not.toHaveBeenCalled();
    await vi.runAllTimersAsync();
    await result;
    expect(done).toHaveBeenCalledOnce();
});
