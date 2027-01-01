import type {
    HookEngine,
    HookEngineOptions,
    HookFn,
    HookKind,
    RegisterOptions,
} from './hook-engine-core';
import { type createHookDispatch, isThenable } from './hook-dispatch';
import type { IndexedHook } from './hook-index';

interface Registration extends RegisterOptions {
    kind: HookKind;
    name: string;
    fn: HookFn;
}

interface HookStore {
    registerLegacy(input: Registration): void;
    removeLegacy(input: Registration): void;
    removeAllLegacy(priority?: number): void;
    matching(kind: HookKind, name: string): readonly IndexedHook[];
    has(kind: HookKind, name?: string, fn?: HookFn): boolean | number;
}

/** The published API is identical for both stores. Keep the selected store,
 * dispatcher and mutable diagnostics local to this engine instance. */
export function createHookFacade(
    options: HookEngineOptions,
    records: HookStore,
    diagnostics: HookEngine['_diagnostics'],
    dispatch: ReturnType<typeof createHookDispatch>
): HookEngine {
    const {
        callAsync,
        callSync,
        dispatchObservers,
        readCurrentPriority,
        recordError,
        logCallbackError,
    } = dispatch;
    const resolveOnKind =
        options.resolveOnKind ??
        ((_name: string, explicitKind: HookKind | undefined) => explicitKind ?? 'action');

    const engine: HookEngine = {
        addFilter(name, fn, priority, acceptedArgs) {
            records.registerLegacy({ kind: 'filter', name, fn, priority, acceptedArgs });
        },
        removeFilter(name, fn, priority) {
            records.removeLegacy({ kind: 'filter', name, fn, priority });
        },
        async applyFilters(name, value, ...args) {
            const callbacks = records.matching('filter', name);
            if (callbacks.length === 0) return value;
            return (await callAsync(callbacks, name, args, true, value)) as typeof value;
        },
        applyFiltersSync(name, value, ...args) {
            const callbacks = records.matching('filter', name);
            if (callbacks.length === 0) return value;
            return callSync(callbacks, name, args, true, value) as typeof value;
        },
        addAction(name, fn, priority, acceptedArgs) {
            records.registerLegacy({ kind: 'action', name, fn, priority, acceptedArgs });
        },
        removeAction(name, fn, priority) {
            records.removeLegacy({ kind: 'action', name, fn, priority });
        },
        async doAction(name, ...args) {
            const callbacks = records.matching('action', name);
            if (callbacks.length) await callAsync(callbacks, name, args, false);
        },
        doActionSync(name, ...args) {
            const callbacks = records.matching('action', name);
            if (callbacks.length) callSync(callbacks, name, args, false);
        },
        _dispatchActionObservers(name, args) {
            return dispatchObservers(records.matching('action', name), name, args);
        },
        hasFilter(name?: string, fn?: HookFn) {
            return records.has('filter', name, fn);
        },
        hasOnlyFilter(name, fn) {
            const entries = records.matching('filter', name);
            return entries.length === 1 && entries[0]!.fn === fn;
        },
        captureFilterChain(names) {
            // A V2 cache refresh can recreate records without replacing the registration.
            const captured = names.map((name) => ({
                name,
                sequences: records.matching('filter', name).map((entry) => entry.sequence),
            }));
            return () =>
                captured.every(({ name, sequences }) => {
                    const current = records.matching('filter', name);
                    return (
                        current.length === sequences.length &&
                        current.every((entry, index) => entry.sequence === sequences[index])
                    );
                });
        },
        hasAction(name?: string, fn?: HookFn) {
            return records.has('action', name, fn);
        },
        removeAllCallbacks(priority?: number) {
            records.removeAllLegacy(priority);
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
