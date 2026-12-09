import { describe, expect, it, vi } from 'vitest';
import {
    createThemeBehaviorHost,
    defineThemeBehavior,
    sourceThemeBehaviorModules,
    type ThemeBehaviorContext,
} from '../theme-behavior';

function moduleFor(setup: (context: ThemeBehaviorContext) => unknown) {
    return () => Promise.resolve({ default: defineThemeBehavior({ setup: setup as never }) });
}

describe('theme behavior host', () => {
    it('runs setup for the active theme and every cleanup when switching away', async () => {
        const events: string[] = [];
        let signal: AbortSignal | undefined;
        const host = createThemeBehaviorHost({
            '../alpha/behavior.ts': moduleFor((context) => {
                signal = context.signal;
                events.push(`setup:${context.themeName}`);
                context.onCleanup(() => events.push('onCleanup'));
                return () => events.push('returned cleanup');
            }),
        });

        await host.activate('alpha', 'alpha', './behavior.ts');
        await host.activate('alpha', 'alpha', './behavior.ts');
        expect(events).toEqual(['setup:alpha']);

        await host.activate('beta', 'beta');
        expect(events).toEqual(['setup:alpha', 'returned cleanup', 'onCleanup']);
        expect(signal?.aborted).toBe(true);
    });

    it('fails closed for behavior that is not shipped by a source theme', async () => {
        const warn = vi.fn();
        const setup = vi.fn();
        const host = createThemeBehaviorHost(
            { '../alpha/behavior.ts': moduleFor(setup) },
            { warn }
        );

        await host.activate('plugin-theme', 'plugin-theme', './behavior.ts');
        await host.activate('alpha', 'alpha', '../alpha/behavior.ts');

        expect(setup).not.toHaveBeenCalled();
        expect(warn).toHaveBeenCalledTimes(2);
    });

    it('cleans up a behavior whose setup finishes after the theme was switched', async () => {
        let finishSetup!: () => void;
        const cleanup = vi.fn();
        const host = createThemeBehaviorHost({
            '../slow/behavior.ts': moduleFor(
                (context) =>
                    new Promise<() => void>((resolve) => {
                        finishSetup = () => resolve(cleanup);
                        context.onCleanup(() => undefined);
                    })
            ),
        });

        const activation = host.activate('slow', 'slow', './behavior.ts');
        await vi.waitFor(() => expect(finishSetup).toBeTypeOf('function'));
        host.deactivate();
        finishSetup();
        await activation;

        expect(cleanup).toHaveBeenCalledTimes(1);
    });

    it('discovers the source themes that ship behavior.ts', () => {
        expect(Object.keys(sourceThemeBehaviorModules)).toContain('../material/behavior.ts');
    });
});
