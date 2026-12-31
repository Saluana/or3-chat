import { describe, expect, it, vi } from 'vitest';
import { createSsrHookEngine } from '../runtime-kernel';

describe.each(['v1', 'v2'] as const)('app hook runtime kernel lifetimes (%s)', (version) => {
    it('creates request-local engines for SSR', async () => {
        const first = createSsrHookEngine(version);
        const second = createSsrHookEngine(version);
        const callback = vi.fn();
        first.addAction('ssr.action', callback);

        await first.doAction('ssr.action');
        await second.doAction('ssr.action');

        expect(first).not.toBe(second);
        expect(callback).toHaveBeenCalledTimes(1);
        expect(first._diagnostics.callbacks()).toBe(1);
        expect(second._diagnostics.callbacks()).toBe(0);
    });
});
