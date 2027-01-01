import type { ActionObserverDispatch, HookEngineOptions, HookFn } from './hook-engine-core';

export const DEFAULT_PRIORITY = 10;

export interface DispatchEntry {
    readonly fn: HookFn;
    readonly priority: number;
    readonly acceptedArgs?: number;
}

export function isThenable(value: unknown): value is PromiseLike<unknown> {
    return (
        typeof value === 'object' &&
        value !== null &&
        typeof (value as { then?: unknown }).then === 'function'
    );
}

export function normalizeAcceptedArgs(value: unknown): number | undefined {
    if (typeof value !== 'number' || !Number.isFinite(value)) {
        return undefined;
    }
    if (value <= 0) return 0;
    return Math.floor(value);
}

export function limitHookArgs(
    args: unknown[],
    acceptedArgs: number | undefined
): unknown[] {
    const normalized = normalizeAcceptedArgs(acceptedArgs);
    if (normalized === undefined) return args;
    return args.slice(0, normalized);
}

type PriorityAlsStore = number[];
interface PriorityAls {
    getStore(): PriorityAlsStore | undefined;
    run<T>(store: PriorityAlsStore, fn: () => T): T;
}

function createPriorityAls(): PriorityAls | null {
    try {
        const proc = (globalThis as { process?: unknown }).process as
            | { getBuiltinModule?: (name: string) => unknown }
            | undefined;
        const ctor = (proc?.getBuiltinModule?.('async_hooks') as
            | { AsyncLocalStorage?: new () => PriorityAls }
            | undefined)?.AsyncLocalStorage;
        if (typeof ctor === 'function') return new ctor();
        const globalCtor = (globalThis as Record<string, unknown>)
            .AsyncLocalStorage as new () => PriorityAls;
        if (typeof globalCtor === 'function') return new globalCtor();
    } catch {
        // Async isolation unavailable; synchronous callback frames still support introspection.
    }
    return null;
}

export function consumeThenableRejection(
    thenable: unknown,
    onRejection: (error: unknown) => void
): void {
    try {
        Promise.resolve(thenable).catch(onRejection);
    } catch {
        // Never let rejection tracking break dispatch.
    }
}

/** Each engine owns its priority context and its in-flight observer deliveries. */
export function createHookDispatch(
    options: HookEngineOptions,
    recordError: (name: string) => void,
    recordTiming: (name: string, ms: number) => void,
) {
    const currentPriorityStack: number[] = [];
    const priorityAls = createPriorityAls();

    function invokeWithFallbackPriority<T>(priority: number, callback: () => T): T {
        if (priorityAls) return callback();
        currentPriorityStack.push(priority);
        try {
            return callback();
        } finally {
            currentPriorityStack.pop();
        }
    }

    function readCurrentPriority(): number | false {
        const store = priorityAls?.getStore();
        if (store && store.length > 0) return store[store.length - 1]!;
        return currentPriorityStack.length > 0
            ? currentPriorityStack[currentPriorityStack.length - 1]!
            : false;
    }

    function setRunningPriority(priority: number, synchronous = true): void {
        const store = priorityAls?.getStore();
        if (store && store.length > 0) {
            store[store.length - 1] = priority;
            return;
        }
        if (synchronous) currentPriorityStack[currentPriorityStack.length - 1] = priority;
    }

    function withAsyncFrame<T>(priority: number, callback: () => T): T {
        if (!priorityAls) return callback();
        const parent = priorityAls.getStore();
        return priorityAls.run(parent?.length ? [...parent, priority] : [priority], callback);
    }

    function withSyncFrame<T>(priority: number, callback: () => T): T {
        return priorityAls
            ? withAsyncFrame(priority, callback)
            : invokeWithFallbackPriority(priority, callback);
    }

    function logCallbackError(
        error: unknown,
        name: string,
        isFilter: boolean,
    ): void {
        if (!options.logCallbackError) return;
        try {
            options.logCallbackError({ error, isFilter, name });
        } catch {
            // Logging failures must never break hook execution.
        }
    }

    function reportSyncThenable(
        thenable: unknown,
        name: string,
        isFilter: boolean
    ): void {
        recordError(name);
        logCallbackError(
            new Error(
                `Synchronous ${isFilter ? 'filter' : 'action'} callback returned a Promise`
            ),
            name,
            isFilter
        );
        consumeThenableRejection(thenable, (error) => {
            recordError(name);
            logCallbackError(error, name, isFilter);
        });
    }

    async function runAsyncBody(
        callbacks: readonly DispatchEntry[],
        name: string,
        args: unknown[],
        isFilter: boolean,
        initialValue?: unknown,
    ): Promise<unknown> {
        let value = initialValue;
        for (const { fn, priority, acceptedArgs } of callbacks) {
            setRunningPriority(priority, false);
            const start = performance.now();
            try {
                const next = await invokeWithFallbackPriority(priority, () => {
                    const callArgs = isFilter ? [value, ...args] : args;
                    return fn(...limitHookArgs(callArgs, acceptedArgs));
                });
                if (isFilter) value = next;
            } catch (error) {
                recordError(name);
                logCallbackError(error, name, isFilter);
            } finally {
                recordTiming(name, performance.now() - start);
            }
        }
        return value;
    }

    async function callAsync(
        callbacks: readonly DispatchEntry[],
        name: string,
        args: unknown[],
        isFilter: boolean,
        initialValue?: unknown,
    ): Promise<unknown> {
        return withAsyncFrame(callbacks[0]?.priority ?? DEFAULT_PRIORITY, () =>
            runAsyncBody(callbacks, name, args, isFilter, initialValue)
        );
    }

    const activeObservers = new WeakMap<HookFn, Set<string>>();

    function runSyncBody(
        callbacks: readonly DispatchEntry[],
        name: string,
        args: unknown[],
        isFilter: boolean,
        initialValue?: unknown,
        observers?: ActionObserverDispatch,
    ): unknown {
        let value = initialValue;
        for (const { fn, priority, acceptedArgs } of callbacks) {
            const active = observers && (observers.active.get(fn) ?? new Set<string>());
            if (active?.has(name)) continue;
            if (active) {
                observers!.active.set(fn, active);
                active.add(name); // Reserve before invocation, including reentrant dispatch.
            }
            let asynchronous = false;
            setRunningPriority(priority);
            const start = performance.now();
            try {
                if (isFilter) {
                    const next = fn(
                        ...limitHookArgs([value, ...args], acceptedArgs)
                    );
                    if (isThenable(next)) {
                        reportSyncThenable(next, name, true);
                    } else {
                        value = next;
                    }
                } else {
                    const callArgs = limitHookArgs(args, acceptedArgs);
                    // Concurrent observer continuations need their own priority
                    // context; later invocations must not mutate that context.
                    const result = observers
                        ? withAsyncFrame(priority, () => fn(...callArgs))
                        : fn(...callArgs);
                    if (isThenable(result)) {
                        if (observers) {
                            asynchronous = true;
                            const completion = Promise.resolve(result)
                                .catch(error => {
                                    recordError(name);
                                    logCallbackError(error, name, false);
                                })
                                .then(() => { active!.delete(name); });
                            observers.pending.push(completion);
                        } else {
                            reportSyncThenable(result, name, false);
                        }
                    }
                }
            } catch (error) {
                recordError(name);
                logCallbackError(error, name, isFilter);
            } finally {
                if (!asynchronous) active?.delete(name);
                recordTiming(name, performance.now() - start);
            }
        }
        return value;
    }

    function callSync(
        callbacks: readonly DispatchEntry[],
        name: string,
        args: unknown[],
        isFilter: boolean,
        initialValue?: unknown,
        observers?: ActionObserverDispatch,
    ): unknown {
        return withSyncFrame(callbacks[0]?.priority ?? DEFAULT_PRIORITY, () =>
            runSyncBody(callbacks, name, args, isFilter, initialValue, observers)
        );
    }

    function dispatchObservers(callbacks: readonly DispatchEntry[], name: string, args: unknown[]): Promise<void> {
        const pending: Promise<unknown>[] = [];
        callSync(callbacks, name, args, false, undefined, { active: activeObservers, pending });
        return Promise.all(pending).then(() => undefined);
    }

    return {
        callAsync, callSync, dispatchObservers, readCurrentPriority, logCallbackError, recordError,
        withAsyncFrame, withSyncFrame, invokeWithFallbackPriority, setRunningPriority,
    };
}
