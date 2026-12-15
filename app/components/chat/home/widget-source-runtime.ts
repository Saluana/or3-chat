import { reactive } from 'vue';
import type { WidgetRow, WidgetPayload, BindingValues } from '~~/shared/workspace-chat-home/source';

type Reader = (signal: AbortSignal) => Promise<WidgetPayload>;

const sources = new Map<string, ReturnType<typeof createSource>>();

// Reuse a fresh snapshot across virtualized remounts only when access was
// remembered. Never retain readers, timers or failed responses here.
const recent = new Map<string, { grant: string; payload: WidgetPayload; expires: number }>();

export function discardSourceGrant(grant: string) {
    for (const [key, entry] of recent) if (entry.grant === grant) recent.delete(key);
}

function createSource(key: string, grant: string | undefined, minutes: number, connector: boolean) {
    const refreshMs = minutes * 60_000;
    const state = reactive({ rows: [] as WidgetRow[], values: undefined as BindingValues | undefined, error: '', busy: false });
    const readers = new Set<Reader>();
    let deadline = 0;
    const saved = recent.get(key);
    if (grant && saved?.grant === grant && saved.expires > Date.now()) {
        state.rows = saved.payload.rows;
        state.values = saved.payload.values;
        deadline = saved.expires;
    }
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
            if (!rows.length && !Object.values(values ?? {}).some(items => items.some(item => item !== null))) {
                state.error = 'No matching items. Check the feed or field names.';
            } else if (grant) {
                recent.delete(key);
                if (recent.size >= 48) recent.delete(recent.keys().next().value!);
                recent.set(key, { grant, payload: { rows, values }, expires: Date.now() + refreshMs });
            }
        } catch {
            if (!controller.signal.aborted && connector) state.values = undefined;
            if (!controller.signal.aborted) state.error = connector
                ? 'Couldn’t read this connector. Check Dashboard → Connectors.'
                : 'Couldn’t load this source. Check the feed address or try again.';
        } finally {
            if (!controller.signal.aborted) {
                state.busy = false;
                request = undefined;
                deadline = Date.now() + refreshMs;
                timer = setTimeout(refresh, refreshMs);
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

// One-time grants cannot populate or restore the remembered cache.
export function subscribeSource(id: string, read: Reader, grant?: string, minutes = 15) {
    const key = JSON.stringify([id, grant, minutes]);
    const source = sources.get(key) ?? createSource(key, grant, minutes, id.startsWith('connector:'));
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
