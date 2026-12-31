import { onTestFinished, vi } from 'vitest';
import { createHookEngine } from '~/core/hooks/hooks';
import { createTypedHookEngine } from '~/core/hooks/typed-hooks';
import { setHookEngine } from '~/core/hooks/useHooks';

export function installTestHooks() {
    const hooks = createTypedHookEngine(createHookEngine());
    setHookEngine(hooks);
    onTestFinished(() => {
        hooks.removeAllCallbacks();
        setHookEngine(null);
    });
    return hooks;
}

// Inject failures at the dispatch boundary. The engine itself catches callback errors.
export function installTestHooksWithActionMock() {
    const hooks = installTestHooks();
    const doAction = vi.fn(async (_name: string, ..._args: unknown[]) => {});
    hooks.doAction = doAction;
    return { doAction, addFilter: hooks.addFilter };
}
