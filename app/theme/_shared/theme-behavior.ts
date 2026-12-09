/**
 * Trusted theme behavior: small client-side scripts a source theme runs
 * while it is active, for interaction feedback that CSS cannot express
 * (for example a ripple that starts where the pointer lands).
 *
 * A theme opts in with `behavior: './behavior.ts'` in `defineTheme()` and
 * default-exports `defineThemeBehavior({ setup })` from that file. The host:
 *
 * - runs `setup(ctx)` after the theme's stylesheets, variables and classes
 *   are applied, in the browser only;
 * - runs every cleanup (the returned function and each `ctx.onCleanup`) and
 *   aborts `ctx.signal` when the theme is switched away, re-activated after
 *   a failure, or the theme plugin is disposed by HMR;
 * - loads behavior modules only from source theme directories
 *   (`app/theme/<name>/behavior.ts` or `app/theme/<name>/behavior/<file>.ts`).
 *   Like custom components, this is reviewed host code. A theme from any
 *   other source cannot supply behavior: its `behavior` field is ignored
 *   (fail closed) rather than executed some other way.
 */

import { THEME_BEHAVIOR_PATH } from './types';

/** Values a theme behavior receives while its theme is active. */
export interface ThemeBehaviorContext {
    /** The active theme's name. */
    readonly themeName: string;
    /** `document.documentElement`, which carries `data-theme`. */
    readonly root: HTMLElement;
    /** Aborted when the theme deactivates; pass it to `addEventListener`. */
    readonly signal: AbortSignal;
    /** Registers work to undo on deactivation. Runs at once if already inactive. */
    onCleanup(cleanup: () => void): void;
    /** True when the user or the OS asked for reduced motion. */
    prefersReducedMotion(): boolean;
}

export type ThemeBehaviorCleanup = () => void;

export interface ThemeBehavior {
    setup(
        context: ThemeBehaviorContext
    ): void | ThemeBehaviorCleanup | Promise<void | ThemeBehaviorCleanup>;
}

/** Identity helper that types a theme's `behavior.ts` default export. */
export function defineThemeBehavior(behavior: ThemeBehavior): ThemeBehavior {
    return behavior;
}

type BehaviorModuleLoader = () => Promise<{ default?: unknown }>;

function isThemeBehavior(value: unknown): value is ThemeBehavior {
    return (
        typeof value === 'object' &&
        value !== null &&
        typeof (value as ThemeBehavior).setup === 'function'
    );
}

function prefersReducedMotion(root: HTMLElement): boolean {
    if (root.dataset.motionResolved) return root.dataset.motionResolved === 'reduced';
    const media = (globalThis as { matchMedia?: typeof globalThis.matchMedia }).matchMedia;
    return media?.call(globalThis, '(prefers-reduced-motion: reduce)').matches ?? false;
}

interface ActiveBehavior {
    themeName: string;
    controller: AbortController;
    cleanups: ThemeBehaviorCleanup[];
}

export interface ThemeBehaviorHost {
    /**
     * Makes `themeName`'s behavior the active one. Re-activating the same
     * theme keeps the running behavior; switching runs the previous cleanup
     * first. Resolves once the new behavior's setup has finished.
     */
    activate(themeName: string, dirName: string, behaviorPath?: string): Promise<void>;
    /** Stops the active behavior, if any. */
    deactivate(): void;
}

export function createThemeBehaviorHost(
    modules: Record<string, BehaviorModuleLoader>,
    options: { warn?: (message: string, error?: unknown) => void } = {}
): ThemeBehaviorHost {
    const warn = options.warn ?? (() => {});
    let active: ActiveBehavior | null = null;
    let generation = 0;

    const runCleanup = (cleanup: ThemeBehaviorCleanup) => {
        try {
            cleanup();
        } catch (error) {
            warn('[theme] behavior cleanup failed', error);
        }
    };

    const deactivate = () => {
        generation += 1;
        const current = active;
        active = null;
        if (!current) return;
        current.controller.abort();
        while (current.cleanups.length > 0) runCleanup(current.cleanups.pop()!);
    };

    const activate = async (themeName: string, dirName: string, behaviorPath?: string) => {
        if (active?.themeName === themeName) return;
        deactivate();
        if (!behaviorPath) return;
        const run = generation;

        const loader = THEME_BEHAVIOR_PATH.test(behaviorPath)
            ? modules[`../${dirName}/${behaviorPath.slice(2)}`]
            : undefined;
        if (!loader) {
            warn(
                `[theme] Ignoring behavior "${behaviorPath}" for "${themeName}": only source themes can ship behavior.ts.`
            );
            return;
        }

        let behavior: unknown;
        try {
            behavior = (await loader()).default;
        } catch (error) {
            warn(`[theme] Failed to load behavior for "${themeName}"`, error);
            return;
        }
        if (run !== generation) return;
        if (!isThemeBehavior(behavior)) {
            warn(`[theme] ${dirName}/${behaviorPath.slice(2)} must default-export defineThemeBehavior({ setup }).`);
            return;
        }

        const root = document.documentElement;
        const controller = new AbortController();
        const state: ActiveBehavior = { themeName, controller, cleanups: [] };
        active = state;
        const onCleanup = (cleanup: ThemeBehaviorCleanup) => {
            if (controller.signal.aborted) runCleanup(cleanup);
            else state.cleanups.push(cleanup);
        };

        try {
            const cleanup = await behavior.setup({
                themeName,
                root,
                signal: controller.signal,
                onCleanup,
                prefersReducedMotion: () => prefersReducedMotion(root),
            });
            if (typeof cleanup === 'function') onCleanup(cleanup);
        } catch (error) {
            warn(`[theme] Behavior setup failed for "${themeName}"`, error);
            if (active === state) deactivate();
        }
    };

    return { activate, deactivate };
}

/** Source-theme behavior modules, discovered like theme.ts and custom components. */
export const sourceThemeBehaviorModules = {
    ...import.meta.glob('../*/behavior.ts'),
    ...import.meta.glob('../*/behavior/*.ts'),
} as Record<string, BehaviorModuleLoader>;
