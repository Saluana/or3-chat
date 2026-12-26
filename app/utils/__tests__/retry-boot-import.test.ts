import { afterEach, expect, it, vi } from 'vitest';
import { retryBootImport } from '../retry-boot-import';

afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

it('parks repeated failures until a wake event and installs only once', async () => {
    vi.useFakeTimers();
    vi.stubGlobal('window', new EventTarget());
    vi.stubGlobal('document', Object.assign(new EventTarget(), { visibilityState: 'hidden' }));
    const load = vi.fn<() => Promise<string>>().mockRejectedValue(new TypeError('offline'));
    const install = vi.fn();
    const report = vi.fn();
    const boot = retryBootImport(load, install, report);
    await Promise.all([boot.start(), boot.start()]);
    await vi.advanceTimersByTimeAsync(90_000);
    expect(load).toHaveBeenCalledTimes(5);
    expect(vi.getTimerCount()).toBe(0);
    document.dispatchEvent(new Event('visibilitychange'));
    expect(load).toHaveBeenCalledTimes(5);
    load.mockResolvedValue('loaded');
    window.dispatchEvent(new Event('online'));
    window.dispatchEvent(new Event('pageshow'));
    await vi.advanceTimersByTimeAsync(0);
    expect(install).toHaveBeenCalledExactlyOnceWith('loaded');
    expect(report).not.toHaveBeenCalled();
    boot.cancel();
});

it('does not install a late result after teardown or retry a partial installation', async () => {
    vi.useFakeTimers();
    const load = vi.fn(async () => 'ready');
    const install = vi.fn(() => { throw new Error('already listening'); });
    const first = retryBootImport(load, install, vi.fn());
    const pending = first.start();
    first.cancel();
    await pending;
    expect(install).not.toHaveBeenCalled();
    const second = retryBootImport(load, install, vi.fn());
    await expect(second.start()).rejects.toThrow('already listening');
    await second.start();
    await vi.advanceTimersByTimeAsync(90_000);
    expect(install).toHaveBeenCalledOnce();
    expect(load).toHaveBeenCalledTimes(2);
    second.cancel();
});
