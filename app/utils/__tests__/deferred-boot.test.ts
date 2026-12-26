import { expect, it, vi } from 'vitest';
import { ensureDeferredBootGroup, registerDeferredBootTask, releaseDeferredBoot } from '../deferred-boot';

it('allows on-demand work before shell mount and releases queued and subsequent idle tasks once', async () => {
    vi.useFakeTimers();
    vi.stubGlobal('requestIdleCallback', undefined);
    const tools = vi.fn();
    const sidebar = vi.fn();
    const palette = vi.fn();
    try {
        registerDeferredBootTask('tools', tools);
        registerDeferredBootTask('sidebar-prefetch', sidebar);
        await vi.runAllTimersAsync();
        expect(tools).not.toHaveBeenCalled();
        expect(sidebar).not.toHaveBeenCalled();
        await ensureDeferredBootGroup('tools');
        expect(tools).toHaveBeenCalledOnce();
        releaseDeferredBoot();
        releaseDeferredBoot();
        await vi.runAllTimersAsync();
        expect(sidebar).toHaveBeenCalledOnce();
        expect(tools).toHaveBeenCalledOnce();
        registerDeferredBootTask('palette', palette);
        await vi.runAllTimersAsync();
        expect(palette).toHaveBeenCalledOnce();
    } finally {
        vi.useRealTimers();
        vi.unstubAllGlobals();
        Reflect.deleteProperty(globalThis, '__or3DeferredBootReleased');
    }
});
