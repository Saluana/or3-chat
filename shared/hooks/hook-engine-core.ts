import { createHookDispatch, DEFAULT_PRIORITY, normalizeAcceptedArgs } from './hook-dispatch';
import { createHookFacade } from './hook-facade';
import { globToRegExp, HookIndex, type IndexedHook } from './hook-index';
import {
    HOOK_DIAGNOSTIC_SAMPLE_CAPACITY,
    HOOK_DIAGNOSTIC_SERIES_CAPACITY,
} from './hook-diagnostics';

export type HookKind = 'action' | 'filter';

export type HookFn = (...args: unknown[]) => unknown;

export interface RegisterOptions {
    priority?: number;
    acceptedArgs?: number;
}

export interface OnOptions extends RegisterOptions {
    kind?: HookKind;
}

/** Internal opt-in delivery used by sync observations, never filters. */
export interface ActionObserverDispatch {
    active: WeakMap<HookFn, Set<string>>;
    pending: Promise<unknown>[];
}

export interface HookEngine {
    addFilter: <F extends HookFn>(
        name: string,
        fn: F,
        priority?: number,
        acceptedArgs?: number
    ) => void;
    removeFilter: <F extends HookFn>(
        name: string,
        fn: F,
        priority?: number
    ) => void;
    applyFilters: <T>(name: string, value: T, ...args: unknown[]) => Promise<T>;
    applyFiltersSync: <T>(name: string, value: T, ...args: unknown[]) => T;

    addAction: <F extends HookFn>(
        name: string,
        fn: F,
        priority?: number,
        acceptedArgs?: number
    ) => void;
    removeAction: <F extends HookFn>(
        name: string,
        fn: F,
        priority?: number
    ) => void;
    doAction: (name: string, ...args: unknown[]) => Promise<void>;
    doActionSync: (name: string, ...args: unknown[]) => void;

    /** Invoke observers now, in registry order, without serial completion waits. */
    _dispatchActionObservers: (name: string, args: unknown[]) => Promise<void>;

    hasFilter: (name?: string, fn?: HookFn) => boolean | number;
    /** True only when this callback is the sole matching filter, including wildcards. */
    hasOnlyFilter: (name: string, fn: HookFn) => boolean;
    /** Read-only ownership receipt; dispatching a filter is never part of validation. */
    captureFilterChain: (names: readonly string[]) => () => boolean;
    hasAction: (name?: string, fn?: HookFn) => boolean | number;
    removeAllCallbacks: (priority?: number) => void;
    currentPriority: () => number | false;

    onceAction: (name: string, fn: HookFn, priority?: number) => () => void;
    on: (name: string, fn: HookFn, opts?: OnOptions) => () => void;
    off: (disposer: () => void) => void;

    _diagnostics: {
        timings: Record<string, number[]>;
        errors: Record<string, number>;
        callbacks(actionOrFilter?: HookKind): number;
    };
}

export interface HookEngineErrorContext {
    error: unknown;
    isFilter: boolean;
    name: string;
}

export interface HookEngineOptions {
    logCallbackError?: (context: HookEngineErrorContext) => void;
    resolveOnKind?: (name: string, explicitKind: HookKind | undefined) => HookKind;
    onOffError?: (error: unknown) => void;
}

const regexCache = new Map<string, RegExp>();
const REGEX_CACHE_CAPACITY = 512;

function getRegex(glob: string): RegExp {
    let regex = regexCache.get(glob);
    if (regex) {
        regexCache.delete(glob);
        regexCache.set(glob, regex);
        return regex;
    }
    regex = globToRegExp(glob);
    regexCache.set(glob, regex);
    while (regexCache.size > REGEX_CACHE_CAPACITY) {
        const oldestGlob = regexCache.keys().next().value as string | undefined;
        if (!oldestGlob) break;
        regexCache.delete(oldestGlob);
    }
    return regex;
}

export function createHookEngine(options: HookEngineOptions = {}): HookEngine {
    // V1 has no activation table or dispatch-plan cache. Keep insertion-order
    // storage and the original writable diagnostics objects for rollback.
    let sequence = 0;
    const indexes = {
        action: new HookIndex<IndexedHook>(),
        filter: new HookIndex<IndexedHook>(),
    };

    function count(index: HookIndex<IndexedHook>): number {
        let total = index.wildcards.length;
        for (const entries of index.exact.values()) total += entries.length;
        return total;
    }

    const diagnostics = {
        timings: {} as Record<string, number[]>,
        errors: {} as Record<string, number>,
        callbacks(kind?: HookKind) {
            return kind ? count(indexes[kind]) : count(indexes.action) + count(indexes.filter);
        },
    };

    function recordTiming(name: string, ms: number) {
        if (Object.hasOwn(diagnostics.timings, name)) {
            const samples = diagnostics.timings[name]!;
            if (samples.length >= HOOK_DIAGNOSTIC_SAMPLE_CAPACITY) {
                samples.shift();
            }
            samples.push(ms);
            return;
        }
        if (
            Object.keys(diagnostics.timings).length >=
            HOOK_DIAGNOSTIC_SERIES_CAPACITY
        ) {
            return;
        }
        diagnostics.timings[name] = [ms];
    }

    function recordError(name: string) {
        if (Object.hasOwn(diagnostics.errors, name)) {
            diagnostics.errors[name] = diagnostics.errors[name]! + 1;
            return;
        }
        if (
            Object.keys(diagnostics.errors).length >=
            HOOK_DIAGNOSTIC_SERIES_CAPACITY
        ) {
            return;
        }
        diagnostics.errors[name] = 1;
    }

    return createHookFacade(options, {
        registerLegacy({ kind, name, fn, priority, acceptedArgs }) {
            const index = indexes[kind];
            const entry = {
                name, fn,
                priority: typeof priority === 'number' ? priority : DEFAULT_PRIORITY,
                acceptedArgs: normalizeAcceptedArgs(acceptedArgs),
                sequence: ++sequence,
            };
            if (name.includes('*')) {
                index.wildcards.push({ ...entry, matcher: getRegex(name) });
            } else {
                const entries = index.exact.get(name) ?? [];
                entries.push(entry);
                index.exact.set(name, entries);
            }
        },
        removeLegacy({ kind, name, fn, priority }) {
            const index = indexes[kind];
            const removing = index.forRemoval(name, fn, typeof priority === 'number' ? priority : undefined);
            if (!removing.length) return;
            if (name.includes('*')) {
                index.wildcards.splice(index.wildcards.indexOf(removing[0]!), 1);
                return;
            }
            const removed = new Set(removing);
            const remaining = index.exact.get(name)!.filter(entry => !removed.has(entry));
            if (remaining.length) index.exact.set(name, remaining);
            else index.exact.delete(name);
        },
        removeAllLegacy(priority) {
            for (const { exact, wildcards } of Object.values(indexes)) {
                if (priority === undefined) {
                    exact.clear();
                    wildcards.length = 0;
                    continue;
                }
                for (const [name, entries] of exact) {
                    const remaining = entries.filter(entry => entry.priority !== priority);
                    if (remaining.length) exact.set(name, remaining);
                    else exact.delete(name);
                }
                for (let i = wildcards.length - 1; i >= 0; i--) {
                    if (wildcards[i]!.priority === priority) wildcards.splice(i, 1);
                }
            }
        },
        matching: (kind, name) => indexes[kind].matching(name),
        has(kind, name, fn) {
            return name ? indexes[kind].has(name, fn) : count(indexes[kind]) > 0;
        },
    }, diagnostics, createHookDispatch(options, recordError, recordTiming));
}
