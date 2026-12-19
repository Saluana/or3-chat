import { onScopeDispose, ref } from 'vue';
import { isChunkLoadError } from '~~/shared/errors';

const delays = [250, 900];

export function downloadFailed(error: unknown) {
    return isChunkLoadError(error) ||
        (error instanceof TypeError && /^(?:Load failed|Failed to fetch|NetworkError)$/i.test(error.message));
}

// Bound an import that never settles when the radio goes away. A timed-out
// import may still populate the browser cache but must not open the view.
export async function withNavigationTimeout<T>(load: () => Promise<T>): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
        return await Promise.race([load(), new Promise<never>((_, reject) => {
            timer = setTimeout(() => reject(new Error('Async component timed out after 15000ms.')), 15_000);
        })]);
    } finally {
        clearTimeout(timer);
    }
}

/** Only retry loading code. Never replay the action that uses it. */
export async function loadNavigationCode<T>(
    load: () => Promise<T>,
    current: () => boolean = () => true,
): Promise<T> {
    for (let attempt = 0; ; attempt++) {
        try {
            return await load();
        } catch (error) {
            const delay = delays[attempt];
            if (delay === undefined || !downloadFailed(error) || !current() ||
                (typeof navigator !== 'undefined' && !navigator.onLine)) throw error;
            await new Promise(resolve => setTimeout(resolve, delay));
            if (!current()) throw error;
        }
    }
}

/** Keep the current pane mounted until the requested destination is usable. */
export function useNavigationLoad() {
    const browser = (globalThis as { window?: EventTarget }).window;
    const failedView = ref('');
    let retry: (() => void) | undefined;
    let revision = 0;

    function cancel() {
        revision++;
        failedView.value = '';
        if (retry) browser?.removeEventListener('online', retry);
        retry = undefined;
    }
    onScopeDispose(cancel);

    async function prepare<T>(
        label: string, load: () => Promise<T>, open: (view: T) => void | Promise<void>,
    ) {
        cancel();
        const request = revision;
        let active = true;
        const current = () => active && request === revision;
        let view: T;
        try {
            view = await withNavigationTimeout(() => loadNavigationCode(load, current));
        } catch (error) {
            if (!current()) return;
            active = false;
            if (!downloadFailed(error)) throw error;
            failedView.value = label;
            retry = () => { if (request === revision) void prepare(label, load, open); };
            browser?.addEventListener('online', retry, { once: true });
            return;
        }
        if (current()) await open(view);
    }

    return { failedView, prepare, retry: () => retry?.(), cancel };
}
