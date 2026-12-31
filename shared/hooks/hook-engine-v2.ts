import { ActivationTable } from '../plugins/activation-table';
import type { HookDiagnostics } from './hook-diagnostics';
import { createV1HookDiagnosticsAdapter } from './hook-diagnostics-compat';
import { createHookFacade } from './hook-facade';
import { HookRecordStore } from './hook-record-store';
import type {
    HookEngine,
    HookEngineOptions,
    HookKind,
} from './hook-engine-core';
import {
    consumeThenableRejection, createHookDispatch, DEFAULT_PRIORITY, isThenable,
    type DispatchEntry, limitHookArgs,
} from './hook-dispatch';

export const LEGACY_HOOK_POLICY = Object.freeze({
    actionMode: 'series' as const,
    errorPolicy: 'continue' as const,
    filterMode: 'series' as const,
    timeoutMs: null,
    syncThenablePolicy: 'reject-and-continue' as const,
});

export type HookErrorPolicy =
    | 'continue'
    | 'stop'
    | 'aggregate'
    | 'rethrow'
    | 'fail-closed';

export interface HookExecutionPolicy {
    readonly actionMode?: 'series' | 'parallel';
    readonly errorPolicy?: HookErrorPolicy;
    readonly timeoutMs?: number | null;
}

export interface HookDefinition {
    readonly kind: HookKind;
    readonly name: string;
    readonly policy: Readonly<{
        actionMode: 'series' | 'parallel';
        errorPolicy: HookErrorPolicy;
        timeoutMs: number | null;
    }>;
}

export interface DefineHookInput {
    readonly kind: HookKind;
    readonly name: string;
    readonly policy?: HookExecutionPolicy;
}

export class HookCallbackTimeoutError extends Error {
    readonly code = 'hook-callback-timeout';
    readonly hookName: string;
    readonly timeoutMs: number;

    constructor(hookName: string, timeoutMs: number) {
        super(`Hook callback for ${hookName} timed out after ${timeoutMs}ms`);
        this.name = 'HookCallbackTimeoutError';
        this.hookName = hookName;
        this.timeoutMs = timeoutMs;
    }
}

export interface HookEngineV2Runtime {
    readonly activationTable: ActivationTable;
    readonly diagnostics: HookDiagnostics;
    readonly records: HookRecordStore;
    defineHook(input: DefineHookInput): HookDefinition;
    inspectDefinitions(): readonly HookDefinition[];
    resetDiagnostics(): void;
}

export interface HookEngineV2 extends HookEngine {
    readonly _runtimeV2: HookEngineV2Runtime;
}

/** Legacy-compatible serial executors backed by the owner-aware V2 record store. */
export function createHookEngineV2(
    options: HookEngineOptions & {
        activationTable?: ActivationTable;
        recordStore?: HookRecordStore;
    } = {},
): HookEngineV2 {
    const activationTable = options.activationTable ?? new ActivationTable();
    const records =
        options.recordStore ?? new HookRecordStore({ activationTable });
    const definitions = new Map<string, HookDefinition>();

    const diagnosticsAdapter = createV1HookDiagnosticsAdapter({
        callbacks: (kind) => records.visibleCount(kind),
    });
    const { diagnostics: runtimeDiagnostics, facade: diagnostics, recordTiming, recordError } = diagnosticsAdapter;
    const dispatch = createHookDispatch(options, recordError, recordTiming);
    const { withAsyncFrame, withSyncFrame, invokeWithFallbackPriority, setRunningPriority, logCallbackError } = dispatch;

    function definitionKey(kind: HookKind, name: string): string {
        return `${kind === 'action' ? 'a' : 'f'}${name}`;
    }

    function defineHook(input: DefineHookInput): HookDefinition {
        if (!input.name) throw new Error('Hook definition name is required');
        const actionMode = input.policy?.actionMode ?? 'series';
        const errorPolicy = input.policy?.errorPolicy ?? 'continue';
        const timeoutMs = input.policy?.timeoutMs ?? null;
        if (input.kind === 'filter' && actionMode === 'parallel') {
            throw new Error(
                'Parallel execution is only valid for action hooks',
            );
        }
        if (actionMode === 'parallel' && errorPolicy === 'stop') {
            throw new Error('Stop policy requires serial action execution');
        }
        if (input.kind === 'action' && errorPolicy === 'fail-closed') {
            throw new Error(
                'Fail-closed execution is only valid for filter hooks',
            );
        }
        if (
            timeoutMs !== null &&
            (!Number.isFinite(timeoutMs) || timeoutMs <= 0)
        ) {
            throw new Error('Hook timeout must be a positive finite number');
        }
        const definition = Object.freeze({
            kind: input.kind,
            name: input.name,
            policy: Object.freeze({ actionMode, errorPolicy, timeoutMs }),
        });
        definitions.set(definitionKey(input.kind, input.name), definition);
        return definition;
    }

    function getDefinition(
        kind: HookKind,
        name: string,
    ): HookDefinition | undefined {
        return definitions.size ? definitions.get(definitionKey(kind, name)) : undefined;
    }

    function invokeWithTimeout<T>(
        name: string,
        timeoutMs: number | null,
        callback: () => T | PromiseLike<T>,
    ): Promise<T> {
        if (timeoutMs === null) return Promise.resolve().then(callback);
        return new Promise<T>((resolve, reject) => {
            const timer = setTimeout(
                () => reject(new HookCallbackTimeoutError(name, timeoutMs)),
                timeoutMs,
            );
            Promise.resolve()
                .then(callback)
                .then(resolve, reject)
                .finally(() => clearTimeout(timer));
        });
    }

    async function runPolicySerialBody(
        callbacks: readonly DispatchEntry[],
        name: string,
        args: unknown[],
        isFilter: boolean,
        initialValue: unknown,
        definition: HookDefinition,
    ): Promise<unknown> {
        const errors: unknown[] = [];
        let value = initialValue;
        for (const { fn, priority, acceptedArgs } of callbacks) {
            setRunningPriority(priority, false);
            const start = performance.now();
            try {
                const invoke = () => {
                    const callArgs = isFilter ? [value, ...args] : args;
                    return fn(...limitHookArgs(callArgs, acceptedArgs));
                };
                const next = await invokeWithTimeout(name, definition.policy.timeoutMs, () =>
                    invokeWithFallbackPriority(priority, invoke)
                );
                if (isFilter) value = next;
            } catch (error) {
                recordError(name);
                logCallbackError(error, name, isFilter);
                errors.push(error);
                if (definition.policy.errorPolicy === 'stop') break;
                if (definition.policy.errorPolicy === 'rethrow') throw error;
                if (definition.policy.errorPolicy === 'fail-closed')
                    return false;
            } finally {
                recordTiming(name, performance.now() - start);
            }
        }
        if (
            definition.policy.errorPolicy === 'aggregate' &&
            errors.length > 0
        ) {
            throw new AggregateError(errors, `Hook ${name} failed`);
        }
        return value;
    }

    async function callPolicySerial(
        callbacks: readonly DispatchEntry[],
        name: string,
        args: unknown[],
        isFilter: boolean,
        initialValue: unknown,
        definition: HookDefinition,
    ): Promise<unknown> {
        return withAsyncFrame(callbacks[0]?.priority ?? DEFAULT_PRIORITY, () =>
            runPolicySerialBody(callbacks, name, args, isFilter, initialValue, definition)
        );
    }

    async function callPolicyParallelAction(
        callbacks: readonly DispatchEntry[],
        name: string,
        args: unknown[],
        definition: HookDefinition,
    ): Promise<void> {
        const firstPriority =
            callbacks[0]?.priority ?? DEFAULT_PRIORITY;
        const runParallel = async () => {
            const results = await Promise.all(
                callbacks.map(async ({ fn, priority, acceptedArgs }) => {
                    const start = performance.now();
                    const call = () => fn(...limitHookArgs(args, acceptedArgs));
                    const invoke = async () => withAsyncFrame(priority, () =>
                        invokeWithTimeout(name, definition.policy.timeoutMs, () =>
                            invokeWithFallbackPriority(priority, call)
                        )
                    );
                    try {
                        await invoke();
                        return { ok: true as const };
                    } catch (error) {
                        recordError(name);
                        logCallbackError(error, name, false);
                        return { ok: false as const, error };
                    } finally {
                        recordTiming(name, performance.now() - start);
                    }
                })
            );
            const errors = results.flatMap((result) =>
                result.ok ? [] : [result.error]
            );
            if (
                errors.length === 0 ||
                definition.policy.errorPolicy === 'continue'
            ) {
                return;
            }
            if (definition.policy.errorPolicy === 'aggregate') {
                throw new AggregateError(errors, `Hook ${name} failed`);
            }
            throw errors[0];
        };
        return withAsyncFrame(firstPriority, runParallel);
    }

    function runPolicySyncBody(
        callbacks: readonly DispatchEntry[],
        name: string,
        args: unknown[],
        isFilter: boolean,
        initialValue: unknown,
        definition: HookDefinition,
    ): unknown {
        const errors: unknown[] = [];
        let value = initialValue;
        for (const { fn, priority, acceptedArgs } of callbacks) {
            setRunningPriority(priority);
            const start = performance.now();
            try {
                const callArgs = isFilter ? [value, ...args] : args;
                const next = fn(...limitHookArgs(callArgs, acceptedArgs));
                if (isThenable(next)) {
                    consumeThenableRejection(next, (error) => {
                        recordError(name);
                        logCallbackError(error, name, isFilter);
                    });
                    throw new Error(
                        `Synchronous ${isFilter ? 'filter' : 'action'} callback returned a Promise`
                    );
                }
                if (isFilter) value = next;
            } catch (error) {
                recordError(name);
                logCallbackError(error, name, isFilter);
                errors.push(error);
                if (definition.policy.errorPolicy === 'stop') break;
                if (definition.policy.errorPolicy === 'rethrow') throw error;
                if (definition.policy.errorPolicy === 'fail-closed')
                    return false;
            } finally {
                recordTiming(name, performance.now() - start);
            }
        }
        if (
            definition.policy.errorPolicy === 'aggregate' &&
            errors.length > 0
        ) {
            throw new AggregateError(errors, `Hook ${name} failed`);
        }
        return value;
    }

    function callPolicySync(
        callbacks: readonly DispatchEntry[],
        name: string,
        args: unknown[],
        isFilter: boolean,
        initialValue: unknown,
        definition: HookDefinition,
    ): unknown {
        if (!isFilter && definition.policy.actionMode === 'parallel') {
            throw new Error(
                `Parallel hook ${name} requires asynchronous dispatch`
            );
        }
        return withSyncFrame(callbacks[0]?.priority ?? DEFAULT_PRIORITY, () =>
            runPolicySyncBody(callbacks, name, args, isFilter, initialValue, definition)
        );
    }

    const engine = createHookFacade(options, records, diagnostics, {
        ...dispatch,
        callAsync(callbacks, name, args, isFilter, value) {
            const definition = getDefinition(isFilter ? 'filter' : 'action', name);
            if (!definition) return dispatch.callAsync(callbacks, name, args, isFilter, value);
            if (!isFilter && definition.policy.actionMode === 'parallel') {
                return callPolicyParallelAction(callbacks, name, args, definition);
            }
            return callPolicySerial(callbacks, name, args, isFilter, value, definition);
        },
        callSync(callbacks, name, args, isFilter, value) {
            const definition = getDefinition(isFilter ? 'filter' : 'action', name);
            if (!definition) return dispatch.callSync(callbacks, name, args, isFilter, value);
            return callPolicySync(callbacks, name, args, isFilter, value, definition);
        },
    });

    return Object.assign(engine, {
        _runtimeV2: Object.freeze({
            activationTable,
            diagnostics: runtimeDiagnostics,
            records,
            defineHook,
            inspectDefinitions: () =>
                Object.freeze(Array.from(definitions.values())),
            resetDiagnostics() {
                diagnostics.timings = {};
                diagnostics.errors = {};
            },
        }),
    });
}
