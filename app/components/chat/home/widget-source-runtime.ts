import { reactive } from 'vue';
import type { WidgetRow, WidgetPayload, BindingValues } from '~~/shared/workspace-chat-home/source';

type Reader = (signal: AbortSignal) => Promise<WidgetPayload>;
const sources = new Map<string, ReturnType<typeof createSource>>();

function createSource() {
    const state = reactive({ rows: [] as WidgetRow[], values: undefined as BindingValues | undefined, error: '', busy: false });
    const readers = new Set<Reader>();
    let deadline = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let request: AbortController | undefined;
    async function refresh() {
        clearTimeout(timer);
        const read = readers.values().next().value;
        if (!read || request) return;
        if (deadline > Date.now()) {
            timer = setTimeout(refresh, deadline - Date.now());
            return;
        }
        const controller = request = new AbortController();
        state.busy = true;
        state.error = '';
        try {
            const { rows, values } = await read(controller.signal);
            if (controller.signal.aborted) return;
            state.rows = rows;
            state.values = values;
            if (!rows.length && !Object.values(values ?? {}).some(items => items.some(item => item !== null))) state.error = 'No matching items. Check the feed or field names.';
        } catch {
            if (!controller.signal.aborted) state.error = 'Couldn’t load this source. Check the feed address or try again.';
        } finally {
            if (!controller.signal.aborted) {
                state.busy = false;
                request = undefined;
                deadline = Date.now() + 15 * 60_000;
                timer = setTimeout(refresh, 15 * 60_000);
            }
        }
    }
    return {
        state, users: 0,
        retry() { deadline = 0; void refresh(); },
        visible(read: Reader, show: boolean) {
            if (show) readers.add(read);
            else readers.delete(read);
            if (readers.size) void refresh();
            else {
                clearTimeout(timer);
                request?.abort();
                request = undefined;
                state.busy = false;
            }
        },
    };
}

// Keep the snapshot while authorized panes are mounted, even when all
// are hidden. Dropping the final permission also discards the snapshot.
export function subscribeSource(key: string, read: Reader) {
    const source = sources.get(key) ?? createSource();
    sources.set(key, source);
    source.users++;
    return {
        state: source.state,
        retry: source.retry,
        visible(show: boolean) { source.visible(read, show); },
        dispose() {
            source.visible(read, false);
            if (!--source.users) sources.delete(key);
        },
    };
}
