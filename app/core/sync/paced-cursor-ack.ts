import { isHistoryProtocolBoundary, StaleHistoryError } from './history-incarnation';

const PACE_MS = 8_000;
const MAX_BACKOFF_MS = 60_000;
const MAX_SERVER_RETRY_MS = 5 * 60_000;

/** Per subscription generation. Only ever queues the already durable high watermark. */
export function createPacedCursorAck(
    lifecycle: AbortSignal,
    acknowledge: (version: number, signal: AbortSignal) => Promise<void>,
    onTerminalFailure: () => void,
) {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    let pending = 0;
    let running = false;
    let backoff = 0;
    function dispose() {
        lifecycle.removeEventListener('abort', dispose);
        controller.abort();
        clearTimeout(timer);
        timer = undefined;
    }
    lifecycle.addEventListener('abort', dispose, { once: true });
    if (lifecycle.aborted) dispose();

    function schedule(delay = PACE_MS) {
        if (controller.signal.aborted || running || timer || !pending) return;
        timer = setTimeout(async () => {
            timer = undefined;
            running = true;
            const version = pending;
            let nextDelay = PACE_MS;
            try {
                await acknowledge(version, controller.signal);
                if (pending === version) pending = 0;
                backoff = 0;
            } catch (error) {
                if (controller.signal.aborted) return;
                const fault = error as { status?: number; statusCode?: number; code?: string; name?: string; retryable?: boolean; retryAfterMs?: number } | undefined;
                const status = fault?.status ?? fault?.statusCode;
                // StaleHistoryError deliberately uses the DOM AbortError name.
                // Opaque proxy refusals can carry a retryable 401/403.
                if (error instanceof StaleHistoryError || isHistoryProtocolBoundary(error) ||
                    fault?.name === 'StaleHistoryError' || fault?.retryable === false ||
                    (fault?.retryable !== true && status !== undefined && status < 500 && status !== 429)) {
                    dispose();
                    onTerminalFailure();
                    return;
                }
                backoff = Math.min(MAX_BACKOFF_MS, backoff ? backoff * 2 : PACE_MS);
                const hint = fault?.retryAfterMs ?? 0;
                nextDelay = Math.max(backoff, Number.isFinite(hint) ? Math.min(hint, MAX_SERVER_RETRY_MS) : 0);
            } finally {
                running = false;
                schedule(nextDelay);
            }
        }, delay);
    }

    return {
        signal: lifecycle,
        dispose,
        queue(version: number) {
            if (controller.signal.aborted) return;
            pending = Math.max(pending, version);
            schedule();
        },
    };
}
