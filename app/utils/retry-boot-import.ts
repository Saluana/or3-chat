// An interrupted chunk download must not strand local work until a reload.
// Only the import is replayable. A partially installed transport may already
// own subscriptions, so installation runs at most once per plugin instance.
export function retryBootImport<T>(
    load: () => Promise<T>,
    install: (modules: T) => void | Promise<void>,
    report: (error: unknown) => void,
) {
    let disposed = false;
    const cancelled = () => disposed;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let failures = 0;
    let started = false;
    let wake: AbortController | undefined;

    function resume() {
        if (disposed) return;
        wake?.abort();
        wake = undefined;
        failures = 0;
        void start().catch(report);
    }

    async function start() {
        if (cancelled() || started || timer !== undefined || wake) return;
        started = true;
        let modules: T;
        try {
            modules = await load();
        } catch {
            if (disposed) return;
            started = false;
            const delay = [500, 2000, 8000, 30000][failures++];
            if (delay !== undefined) {
                timer = setTimeout(() => {
                    timer = undefined;
                    void start().catch(report);
                }, delay);
            } else if (typeof window !== 'undefined') {
                wake = new AbortController();
                const options = { signal: wake.signal };
                window.addEventListener('online', resume, options);
                window.addEventListener('pageshow', resume, options);
                document.addEventListener('visibilitychange', () => {
                    if (document.visibilityState === 'visible') resume();
                }, options);
            }
            return;
        }
        if (!disposed) await install(modules);
    }

    function cancel() {
        disposed = true;
        if (timer !== undefined) clearTimeout(timer);
        wake?.abort();
    }
    return { start, cancel };
}
