// @vitest-environment node
import { afterEach, expect, it, vi } from 'vitest';
import { backupOriginal } from '../backup-original';

afterEach(() => { vi.useRealTimers(); });

it('allows a slow archive consumer and resets the idle limit after every read', async () => {
    vi.useFakeTimers();
    let upstream!: AbortSignal;
    const original = backupOriginal(async signal => {
        upstream = signal;
        let index = 0;
        return new Response(new ReadableStream({
            async pull(controller) {
                await new Promise(resolve => setTimeout(resolve, 90));
                if (++index > 4) controller.close();
                else controller.enqueue(Uint8Array.of(index));
            },
        }, { highWaterMark: 0 }));
    }, new AbortController().signal, 100);
    for (let i = 1; i <= 5; i++) {
        const read = original.next();
        await vi.advanceTimersByTimeAsync(90);
        if (i <= 4) expect((await read).value).toEqual(Uint8Array.of(i));
        else expect((await read).done).toBe(true);
        await vi.advanceTimersByTimeAsync(500);
        expect(upstream.aborted).toBe(false);
    }
    expect(vi.getTimerCount()).toBe(0);
});

it('aborts an upstream connection that never returns headers', async () => {
    vi.useFakeTimers();
    const original = backupOriginal(signal => new Promise((_, reject) => {
        signal.addEventListener('abort', () => reject(signal.reason));
    }), new AbortController().signal, 100);
    const rejected = expect(original.next()).rejects.toThrow('Timed out');
    await vi.advanceTimersByTimeAsync(100);
    await rejected;
});

it('stops waiting for a provider that ignores cancellation and closes the late original', async () => {
    vi.useFakeTimers();
    const late = Promise.withResolvers<Response>();
    const cancel = vi.fn();
    const original = backupOriginal(() => late.promise, new AbortController().signal, 100);
    const rejected = expect(original.next()).rejects.toThrow('Timed out');
    await vi.advanceTimersByTimeAsync(100);
    await rejected;
    late.resolve(new Response(new ReadableStream({ cancel })));
    await late.promise;
    expect(cancel).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
});

it.each(['idle', 'disconnect'])('cancels an outstanding read on %s without treating it as EOF', async reason => {
    vi.useFakeTimers();
    const cancel = vi.fn();
    const client = new AbortController();
    const original = backupOriginal(async () => new Response(new ReadableStream({
        start(controller) { controller.enqueue(Uint8Array.of(1)); },
        cancel,
    })), client.signal, 100);
    await original.next();
    const rejected = expect(original.next()).rejects.toThrow(reason === 'idle' ? 'Timed out' : 'client left');
    if (reason === 'idle') await vi.advanceTimersByTimeAsync(100);
    else client.abort(new Error('client left'));
    await rejected;
    expect(cancel).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
});
