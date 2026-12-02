import { redactErrorText } from '../errors';

/** Handler failures must stay non-empty and safe to persist, display and send to the model. */
export function toolExecutionErrorMessage(error: unknown): string {
    const message = error instanceof Error ? error.message : typeof error === 'string' ? error : '';
    return redactErrorText(message).trim() || 'Tool execution failed.';
}

export class ToolExecutionTimeoutError extends Error {
    constructor(readonly timeoutMs: number) {
        super(`Tool handler exceeded ${timeoutMs}ms`);
        this.name = 'ToolExecutionTimeoutError';
    }
}

export class ToolExecutionAbortedError extends Error {
    constructor() {
        super('Tool execution was aborted');
        this.name = 'ToolExecutionAbortedError';
    }
}

type HandlerOutcome = 'returned' | 'rejected';
type Observation =
    | { phase: 'started' }
    | { phase: 'finished'; outcome: HandlerOutcome | 'timeout' | 'cancelled'; elapsedMs: number }
    | { phase: 'settled'; outcome: HandlerOutcome; late: boolean; elapsedMs: number };

type Actions = import('../../packages/plugin-sdk/src/contracts').PluginToolCallActionMap;
type Origin = Actions['ai.tool.call:action:started'];

export function toolCallObserver(origin: Origin, emit: (...args: { [K in keyof Actions]: [K, Actions[K]] }[keyof Actions]) => void) {
    return (event: Observation) => {
        if (event.phase === 'started') emit('ai.tool.call:action:started', Object.freeze({ ...origin }));
        else if (event.phase === 'finished') emit('ai.tool.call:action:finished',
            Object.freeze({ ...origin, outcome: event.outcome, elapsedMs: event.elapsedMs }));
        else emit('ai.tool.call:action:settled',
            Object.freeze({ ...origin, outcome: event.outcome, elapsedMs: event.elapsedMs, late: event.late }));
    };
}

/** Execute with a child signal while guaranteeing timer/listener cleanup. */
export function executeWithAbortTimeout<T>(params: {
    signal: AbortSignal;
    timeoutMs: number;
    observe?: (event: Observation) => void;
    execute: (signal: AbortSignal) => Promise<T> | T;
}): Promise<T> {
    return new Promise<T>((resolve, reject) => {
        const controller = new AbortController();
        let settled = false;
        let startedAt: number | undefined;
        const elapsed = (start: number) => Math.round(performance.now() - start);
        const onHandlerSettled = (outcome: HandlerOutcome, callback: () => void) => {
            if (startedAt === undefined) return;
            const late = settled;
            if (!late) {
                settle(callback);
                params.observe?.({ phase: 'finished', outcome, elapsedMs: elapsed(startedAt) });
            }
            params.observe?.({ phase: 'settled', outcome, elapsedMs: elapsed(startedAt), late });
        };
        let timer: ReturnType<typeof setTimeout> | undefined;

        const cleanup = () => {
            if (timer !== undefined) clearTimeout(timer);
            params.signal.removeEventListener('abort', onCallerAbort);
        };
        const settle = (callback: () => void) => {
            if (settled) return;
            settled = true;
            cleanup();
            callback();
        };
        const abortWith = (error: Error) => {
            if (settled) return;
            controller.abort(error);
            settle(() => reject(error));
            if (startedAt !== undefined) params.observe?.({ phase: 'finished',
                outcome: error instanceof ToolExecutionTimeoutError ? 'timeout' : 'cancelled', elapsedMs: elapsed(startedAt) });
        };
        const onCallerAbort = () => abortWith(new ToolExecutionAbortedError());

        if (params.signal.aborted) {
            onCallerAbort();
            return;
        }
        params.signal.addEventListener('abort', onCallerAbort, { once: true });
        timer = setTimeout(
            () => abortWith(new ToolExecutionTimeoutError(params.timeoutMs)),
            params.timeoutMs
        );

        Promise.resolve()
            .then(() => {
                // Stop may arrive after scheduling but before the handler starts.
                controller.signal.throwIfAborted();
                startedAt = performance.now();
                params.observe?.({ phase: 'started' });
                return params.execute(controller.signal);
            })
            .then(
                (value) => onHandlerSettled('returned', () => resolve(value)),
                (error: unknown) => onHandlerSettled('rejected', () => reject(error))
            );
    });
}

