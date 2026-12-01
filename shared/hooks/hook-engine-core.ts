import { createHookDispatch, DEFAULT_PRIORITY, isThenable, normalizeAcceptedArgs } from './hook-dispatch';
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

interface CallbackEntry<F extends HookFn = HookFn> {
    fn: F;
    priority: number;
    acceptedArgs?: number;
    id: number;
    name: string;
}

interface CompiledPattern {
    pattern: string;
    regex: RegExp;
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

function globToRegExp(glob: string): RegExp {
    const escaped = glob
        .replace(/[.+^${}()|[\]\\]/g, '\\$&')
        .replace(/\*/g, '.*');
    return new RegExp(`^${escaped}$`);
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

function sortCallbacks<T extends CallbackEntry>(arr: T[]): T[] {
    return arr.sort((a, b) => a.priority - b.priority || a.id - b.id);
}

export function createHookEngine(options: HookEngineOptions = {}): HookEngine {
    const resolveOnKind =
        options.resolveOnKind ??
        ((_name: string, explicitKind: HookKind | undefined) =>
            explicitKind ?? 'action');
    let counter = 0;
    const actions = new Map<string, CallbackEntry[]>();
    const filters = new Map<string, CallbackEntry[]>();
    const actionWildcards: {
        pattern: CompiledPattern;
        entry: CallbackEntry;
    }[] = [];
    const filterWildcards: {
        pattern: CompiledPattern;
        entry: CallbackEntry;
    }[] = [];

    function getMatching(
        map: Map<string, CallbackEntry[]>,
        wildcards: { pattern: CompiledPattern; entry: CallbackEntry }[],
        name: string
    ): CallbackEntry[] {
        const list = map.get(name)
            ? [...(map.get(name) as CallbackEntry[])]
            : [];
        if (wildcards.length) {
            for (const { pattern, entry } of wildcards) {
                if (pattern.regex.test(name)) {
                    list.push(entry);
                }
            }
        }
        return sortCallbacks(list);
    }

    function add(
        map: Map<string, CallbackEntry[]>,
        wildcards: { pattern: CompiledPattern; entry: CallbackEntry }[],
        name: string,
        fn: HookFn,
        priority?: number,
        acceptedArgs?: number
    ) {
        const nextPriority =
            typeof priority === 'number' ? priority : DEFAULT_PRIORITY;
        const entry: CallbackEntry = {
            fn,
            priority: nextPriority,
            acceptedArgs: normalizeAcceptedArgs(acceptedArgs),
            id: ++counter,
            name,
        };
        if (name.includes('*')) {
            wildcards.push({
                pattern: { pattern: name, regex: getRegex(name) },
                entry,
            });
            return;
        }

        const list = map.get(name) || [];
        list.push(entry);
        map.set(name, list);
    }

    function remove(
        map: Map<string, CallbackEntry[]>,
        wildcards: { pattern: CompiledPattern; entry: CallbackEntry }[],
        name: string,
        fn: HookFn,
        priority?: number
    ) {
        const expectedPriority =
            typeof priority === 'number' ? priority : undefined;

        if (name.includes('*')) {
            const index = wildcards.findIndex(
                (entry) =>
                    entry.pattern.pattern === name &&
                    entry.entry.fn === fn &&
                    (expectedPriority === undefined ||
                        entry.entry.priority === expectedPriority)
            );
            if (index >= 0) {
                wildcards.splice(index, 1);
            }
            return;
        }

        const list = map.get(name);
        if (!list) {
            return;
        }

        const filtered = list.filter(
            (entry) =>
                !(
                    entry.fn === fn &&
                    (expectedPriority === undefined ||
                        entry.priority === expectedPriority)
                )
        );

        if (filtered.length > 0) {
            map.set(name, filtered);
        } else {
            map.delete(name);
        }
    }

    function has(
        map: Map<string, CallbackEntry[]>,
        wildcards: { pattern: CompiledPattern; entry: CallbackEntry }[],
        name?: string,
        fn?: HookFn
    ): boolean | number {
        if (!name) {
            return (
                Array.from(map.values()).some((entries) => entries.length > 0) ||
                wildcards.length > 0
            );
        }

        if (fn) {
            const existing = (map.get(name) || []).find((entry) => entry.fn === fn);
            if (existing) {
                return existing.priority;
            }

            const wildcard = wildcards.find(
                (entry) =>
                    entry.pattern.pattern === name && entry.entry.fn === fn
            );
            return wildcard ? wildcard.entry.priority : false;
        }

        return (
            (map.get(name) || []).length > 0 ||
            wildcards.some((entry) => entry.pattern.regex.test(name))
        );
    }

    function removeAll(
        map: Map<string, CallbackEntry[]>,
        wildcards: { pattern: CompiledPattern; entry: CallbackEntry }[],
        priority?: number
    ) {
        if (priority === undefined) {
            map.clear();
            wildcards.length = 0;
            return;
        }

        for (const [name, entries] of map) {
            const filtered = entries.filter((entry) => entry.priority !== priority);
            if (filtered.length > 0) {
                map.set(name, filtered);
            } else {
                map.delete(name);
            }
        }

        for (let index = wildcards.length - 1; index >= 0; index--) {
            const entry = wildcards[index];
            if (entry && entry.entry.priority === priority) {
                wildcards.splice(index, 1);
            }
        }
    }

    const diagnostics = {
        timings: {} as Record<string, number[]>,
        errors: {} as Record<string, number>,
        callbacks(kind?: HookKind) {
            const count = (
                map: Map<string, CallbackEntry[]>,
                wildcards: { pattern: CompiledPattern; entry: CallbackEntry }[]
            ) =>
                Array.from(map.values()).reduce(
                    (total, entries) => total + entries.length,
                    0
                ) + wildcards.length;

            if (!kind) {
                return (
                    count(actions, actionWildcards) +
                    count(filters, filterWildcards)
                );
            }

            return kind === 'action'
                ? count(actions, actionWildcards)
                : count(filters, filterWildcards);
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

    const { callAsync, callSync, dispatchObservers, readCurrentPriority, logCallbackError } =
        createHookDispatch(options, recordError, recordTiming);

    const engine: HookEngine = {
        addFilter(name, fn, priority, acceptedArgs?) {
            add(filters, filterWildcards, name, fn, priority, acceptedArgs);
        },
        removeFilter(name, fn, priority) {
            remove(filters, filterWildcards, name, fn, priority);
        },
        async applyFilters(name, value, ...args) {
            const callbacks = getMatching(filters, filterWildcards, name);
            if (callbacks.length === 0) {
                return value;
            }

            return (await callAsync(
                callbacks,
                name,
                args,
                true,
                value
            )) as typeof value;
        },
        applyFiltersSync(name, value, ...args) {
            const callbacks = getMatching(filters, filterWildcards, name);
            if (callbacks.length === 0) {
                return value;
            }

            return callSync(callbacks, name, args, true, value) as typeof value;
        },
        addAction(name, fn, priority, acceptedArgs?) {
            add(actions, actionWildcards, name, fn, priority, acceptedArgs);
        },
        removeAction(name, fn, priority) {
            remove(actions, actionWildcards, name, fn, priority);
        },
        async doAction(name, ...args) {
            const callbacks = getMatching(actions, actionWildcards, name);
            if (callbacks.length === 0) {
                return;
            }

            await callAsync(callbacks, name, args, false);
        },
        doActionSync(name, ...args) {
            const callbacks = getMatching(actions, actionWildcards, name);
            if (callbacks.length === 0) {
                return;
            }

            callSync(callbacks, name, args, false);
        },
        _dispatchActionObservers(name, args) {
            return dispatchObservers(getMatching(actions, actionWildcards, name), name, args);
        },
        hasFilter(name?: string, fn?: HookFn) {
            return has(filters, filterWildcards, name, fn);
        },
        hasOnlyFilter(name, fn) {
            const entries = getMatching(filters, filterWildcards, name);
            return entries.length === 1 && entries[0]!.fn === fn;
        },
        captureFilterChain(names) {
            const captured = names.map((name) => ({ name, entries: [...getMatching(filters, filterWildcards, name)] }));
            return () => captured.every(({ name, entries }) => {
                const current = getMatching(filters, filterWildcards, name);
                return current.length === entries.length && current.every((entry, index) => entry === entries[index]);
            });
        },
        hasAction(name?: string, fn?: HookFn) {
            return has(actions, actionWildcards, name, fn);
        },
        removeAllCallbacks(priority?: number) {
            removeAll(actions, actionWildcards, priority);
            removeAll(filters, filterWildcards, priority);
        },
        currentPriority: readCurrentPriority,
        onceAction(name, fn, priority) {
            let settled = false;
            const wrapper = (...args: unknown[]) => {
                if (settled) return;
                settled = true;
                engine.removeAction(name, wrapper, priority);
                const result = fn(...args);
                if (isThenable(result)) {
                    // Ensure async onceAction participates in doAction awaiting
                    // and records failures instead of leaving unhandled rejections.
                    return Promise.resolve(result).catch((error) => {
                        recordError(name);
                        logCallbackError(error, name, false);
                    });
                }
                return result;
            };

            engine.addAction(name, wrapper, priority);
            return () => engine.removeAction(name, wrapper, priority);
        },
        on(name, fn, opts) {
            const kind = resolveOnKind(name, opts?.kind);
            const priority = opts?.priority;
            const acceptedArgs = opts?.acceptedArgs;

            if (kind === 'filter') {
                engine.addFilter(name, fn, priority, acceptedArgs);
                return () => engine.removeFilter(name, fn, priority);
            }

            engine.addAction(name, fn, priority, acceptedArgs);
            return () => engine.removeAction(name, fn, priority);
        },
        off(disposer) {
            if (!options.onOffError) {
                disposer();
                return;
            }

            try {
                disposer();
            } catch (error) {
                options.onOffError(error);
            }
        },
        _diagnostics: diagnostics,
    };

    return engine;
}
