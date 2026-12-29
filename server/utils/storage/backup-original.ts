/**
 * Bound opening the original and waiting for each nonempty read. No timer
 * runs while the archive consumer is applying backpressure between chunks.
 */
export async function* backupOriginal(
    open: (signal: AbortSignal) => Promise<Response>,
    disconnected: AbortSignal,
    timeoutMs = 120_000,
): AsyncGenerator<Uint8Array> {
    const controller = new AbortController();
    const signal = AbortSignal.any([controller.signal, disconnected]);
    let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
    const cancel = () => { void reader?.cancel().catch(() => {}); };
    const expire = () => controller.abort(new Error('Timed out waiting for the backup original.'));
    signal.throwIfAborted();
    // Grant creation and older adapters may not observe the signal. Stop
    // waiting promptly and close any body that arrives after cancellation.
    const { promise: aborted, reject } = Promise.withResolvers<never>();
    const onAbort = () => {
        reject(signal.reason);
        cancel();
    };
    signal.addEventListener('abort', onAbort, { once: true });
    let timer = setTimeout(expire, timeoutMs);
    try {
        const opening = open(signal).then(response => {
            if (signal.aborted) void response.body?.cancel().catch(() => {});
            return response;
        });
        const response = await Promise.race([opening, aborted]);
        clearTimeout(timer);
        reader = response.body?.getReader();
        signal.throwIfAborted();
        if (!response.ok || !reader) throw new Error('An original file is unavailable.');
        for (;;) {
            signal.throwIfAborted();
            timer = setTimeout(expire, timeoutMs);
            let chunk;
            do {
                chunk = await reader.read();
                signal.throwIfAborted();
                if (chunk.done) return;
                // Immediately resolved empty reads must let the idle timer run.
                if (!chunk.value.byteLength) await new Promise<void>(resolve => setImmediate(resolve));
            } while (!chunk.value.byteLength);
            clearTimeout(timer);
            yield chunk.value;
        }
    } finally {
        clearTimeout(timer);
        signal.removeEventListener('abort', onAbort);
        cancel();
    }
}
