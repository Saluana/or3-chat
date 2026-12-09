import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createPacedCursorAck } from '../paced-cursor-ack';

describe('paced cursor receipts', () => {
    beforeEach(() => vi.useFakeTimers());
    afterEach(() => vi.useRealTimers());

    it('sends only the highest applied version in a burst', async () => {
        const lifecycle = new AbortController();
        const send = vi.fn(async (_version: number, _signal: AbortSignal) => {});
        const paced = createPacedCursorAck(lifecycle.signal, send, vi.fn());
        paced.queue(10);
        paced.queue(20);
        paced.queue(15);
        await vi.advanceTimersByTimeAsync(7_999);
        expect(send).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(1);
        expect(send).toHaveBeenCalledOnce();
        expect(send.mock.calls[0]?.[0]).toBe(20);
        lifecycle.abort();
    });

    it('keeps later durable coverage on throttling and honors Retry-After', async () => {
        const lifecycle = new AbortController();
        const send = vi.fn(async (_version: number, _signal: AbortSignal) => {});
        send.mockRejectedValueOnce({ status: 429, retryAfterMs: 20_000 });
        const paced = createPacedCursorAck(lifecycle.signal, send, vi.fn());
        paced.queue(10);
        await vi.advanceTimersByTimeAsync(8_000);
        paced.queue(12);
        await vi.advanceTimersByTimeAsync(19_999);
        expect(send).toHaveBeenCalledOnce();
        await vi.advanceTimersByTimeAsync(1);
        expect(send.mock.calls.map(([version]) => version)).toEqual([10, 12]);
        lifecycle.abort();
    });

    it('cancels unsent and in-flight acknowledgements on lifecycle changes', async () => {
        const lifecycle = new AbortController();
        const send = vi.fn((_version: number, signal: AbortSignal) => new Promise<void>((_resolve, reject) =>
            signal.addEventListener('abort', () => reject(Error('aborted')), { once: true })));
        const terminal = vi.fn();
        const paced = createPacedCursorAck(lifecycle.signal, send, terminal);
        paced.queue(10);
        await vi.advanceTimersByTimeAsync(8_000);
        paced.queue(30);
        lifecycle.abort();
        await vi.runAllTimersAsync();
        expect(send).toHaveBeenCalledOnce();
        expect(send.mock.calls[0]?.[1].aborted).toBe(true);
        expect(terminal).not.toHaveBeenCalled();
    });

    it('hands terminal authorization errors back to the subscription', async () => {
        const terminal = vi.fn();
        const send = vi.fn().mockRejectedValue({ status: 403 });
        const paced = createPacedCursorAck(new AbortController().signal, send, terminal);
        paced.queue(10);
        await vi.runAllTimersAsync();
        expect(terminal).toHaveBeenCalledOnce();
        expect(send).toHaveBeenCalledOnce();
    });
});
