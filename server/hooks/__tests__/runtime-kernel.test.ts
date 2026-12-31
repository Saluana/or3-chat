import { describe, expect, it, vi } from 'vitest';
import { createTypedAdminHookEngine } from '../typed-hooks';
import { createHookEngine } from '../hook-engine';
import { createServerHookEngine } from '../runtime-kernel';

describe.each(['v1', 'v2'] as const)('server hook runtime kernel lifetimes (%s)', (version) => {
    it('creates isolated engines for specialized server owners', async () => {
        const authOwner = createServerHookEngine(version);
        const adminOwner = createServerHookEngine(version);
        const callback = vi.fn();
        authOwner.addAction('server.action', callback);

        await authOwner.doAction('server.action');
        await adminOwner.doAction('server.action');

        expect(authOwner).not.toBe(adminOwner);
        expect(callback).toHaveBeenCalledTimes(1);
        expect('_runtimeV2' in authOwner).toBe(version === 'v2');
        expect('_runtimeV2' in adminOwner).toBe(version === 'v2');
    });

    it('preserves typed admin wrappers and filter-kind inference', async () => {
        const engine = createServerHookEngine(version);
        const typed = createTypedAdminHookEngine(engine);
        const filter = vi.fn((value: unknown) => value);
        const dispose = engine.on('admin.demo:filter:value', filter);

        await engine.applyFilters('admin.demo:filter:value', 'value');
        dispose();

        expect(filter).toHaveBeenCalledWith('value');
        expect(typed._engine).toBe(engine);
        expect(typed._diagnostics).toBe(engine._diagnostics);
    });

    it('retains V1 as the exported production factory until startup cutover', () => {
        expect('_runtimeV2' in createHookEngine()).toBe(false);
        expect('_runtimeV2' in createServerHookEngine(version)).toBe(version === 'v2');
    });
});
