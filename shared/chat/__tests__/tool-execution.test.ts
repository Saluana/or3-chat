import { afterEach, describe, expect, it, vi } from 'vitest';
import {
    executeWithAbortTimeout,
    ToolExecutionAbortedError,
    ToolExecutionTimeoutError,
} from '../tool-execution';

afterEach(() => {
    vi.useRealTimers();
});

describe('executeWithAbortTimeout', () => {
    it('observes a late handler return once after the caller has stopped waiting', async () => {
        const caller = new AbortController();
        let finish!: (value: string) => void;
        const observe = vi.fn();
        const execution = executeWithAbortTimeout({
            signal: caller.signal, timeoutMs: 1000, observe,
            execute: () => new Promise<string>(resolve => { finish = resolve; }),
        });
        await Promise.resolve();
        caller.abort();
        await expect(execution).rejects.toBeInstanceOf(ToolExecutionAbortedError);
        expect(observe.mock.calls.map(([event]) => event.phase)).toEqual(['started', 'finished']);
        expect(observe.mock.calls[1]?.[0].outcome).toBe('cancelled');
        finish('private result');
        await vi.waitFor(() => expect(observe).toHaveBeenCalledTimes(3));
        expect(observe.mock.calls[2]?.[0]).toEqual({
            phase: 'settled', outcome: 'returned', late: true, elapsedMs: expect.any(Number),
        });
    });

    it('clears its timer after fast success', async () => {
        vi.useFakeTimers();
        await expect(executeWithAbortTimeout({
            signal: new AbortController().signal,
            timeoutMs: 100,
            execute: () => 'ok',
        })).resolves.toBe('ok');
        expect(vi.getTimerCount()).toBe(0);
    });

    it('aborts cooperative work with a typed timeout', async () => {
        vi.useFakeTimers();
        let childSignal: AbortSignal | undefined;
        const execution = executeWithAbortTimeout({
            signal: new AbortController().signal,
            timeoutMs: 10,
            execute: (signal) => {
                childSignal = signal;
                return new Promise(() => undefined);
            },
        });
        const rejection = expect(execution).rejects.toBeInstanceOf(ToolExecutionTimeoutError);
        await vi.advanceTimersByTimeAsync(10);
        await rejection;
        expect(childSignal?.aborted).toBe(true);
        expect(vi.getTimerCount()).toBe(0);
    });

    it('propagates caller cancellation as abort, not timeout', async () => {
        const caller = new AbortController();
        const handler = vi.fn(() => new Promise<string>(() => undefined));
        const execution = executeWithAbortTimeout({
            signal: caller.signal,
            timeoutMs: 1_000,
            execute: handler,
        });
        caller.abort();
        await expect(execution).rejects.toBeInstanceOf(ToolExecutionAbortedError);
        expect(handler).not.toHaveBeenCalled();
    });

    it('does not classify an ordinary error containing timeout as a timeout', async () => {
        await expect(executeWithAbortTimeout({
            signal: new AbortController().signal,
            timeoutMs: 1_000,
            execute: () => { throw new Error('business timeout policy rejected'); },
        })).rejects.toMatchObject({
            name: 'Error',
            message: 'business timeout policy rejected',
        });
    });
});
