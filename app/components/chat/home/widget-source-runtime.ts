import { reactive } from 'vue';
import { subscribePrivateCacheReset } from '~/utils/private-cache-reset';
import type { WidgetRow, WidgetPayload, BindingValues } from '~~/shared/workspace-chat-home/source';

type Reader = (signal: AbortSignal) => Promise<WidgetPayload>;

const sources = new Map<string, ReturnType<typeof createSource>>();

// Reuse a fresh snapshot across virtualized remounts only when access was
// remembered. Never retain readers, timers or failed responses here.
const recent = new Map<string, { grant: string; payload: WidgetPayload; expires: number }>();

export function discardSourceGrant(grant: string) {
    for (const [key, entry] of recent) if (entry.grant === grant) recent.delete(key);
    for (const [key, source] of sources) {
        if (source.grant !== grant) continue;
        source.revoke();
        sources.delete(key);
    }
}

let stop: (() => void) | undefined;
function reset() {
    recent.clear();
    for (const source of sources.values()) source.revoke();
    sources.clear();
}
if (import.meta.hot) import.meta.hot.dispose(() => { stop?.(); reset(); });

function publicSourceError(error: unknown) {
    const failure = error as { status?: number; data?: { data?: { reason?: string } } } | null;
    switch (failure?.status) {
        case 401: return 'Sign in again to refresh this widget.';
        case 403: case 409: return 'Access or the widget has changed. Reload Home.';
        case 429: return 'Too many refreshes. Try again in a minute.';
    }
    switch (failure?.data?.data?.reason) {
        case 'busy': return 'The source is rate limiting requests. Try again later.';
        case 'private': return 'The source denied access. Choose a public address.';
        case 'format': return 'The response doesn’t match the expected feed or JSON format.';
        case 'size': return 'This response exceeds 512 KiB. Request fewer items.';
        case 'timeout': return 'The source took too long to respond.';
        default: return 'Couldn’t load this source. Check the feed address or try again.';
    }
}

function createSource(key: string, grant: string | undefined, minutes: number, connector: boolean, tool: boolean) {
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
    let revoked = false;
    function finish() {
        state.busy = false;
        request = undefined;
        deadline = Date.now() + refreshMs;
        timer = setTimeout(refresh, refreshMs);
    }
    async function refresh() {
        clearTimeout(timer);
        const read = readers.values().next().value;
        if (!read || request || revoked) return;
        if (deadline > Date.now()) {
            timer = setTimeout(refresh, deadline - Date.now());
            return;
        }
        const controller = request = new AbortController();
        state.busy = true;
        state.error = '';
        // A disconnected reader may never settle, even when asked to abort.
        const timeout = setTimeout(() => {
            if (request !== controller) return;
            controller.abort();
            if (connector || tool) state.values = undefined;
            state.error = 'This widget took too long to refresh. Try again.';
            finish();
        }, 60_000);
        controller.signal.addEventListener('abort', () => clearTimeout(timeout), { once: true });
        try {
            const { rows, values } = await read(controller.signal);
            if (controller.signal.aborted) return;
            state.rows = rows;
            state.values = values;
            if (!tool && !rows.length && !Object.values(values ?? {}).some(items => items.some(item => item !== null))) {
                state.error = Object.values(values ?? {}).some(items => items.length)
                    ? 'The source returned data, but no matching fields. Check the widget’s field names.'
                    : 'No matching items. Check the feed or field names.';
            } else if (grant) {
                recent.delete(key);
                if (recent.size >= 48) recent.delete(recent.keys().next().value!);
                recent.set(key, { grant, payload: { rows, values }, expires: Date.now() + refreshMs });
            }
        } catch (error) {
            if (!controller.signal.aborted && (connector || tool)) state.values = undefined;
            if (!controller.signal.aborted) state.error = tool ? 'Couldn’t refresh this tool.' : connector
                ? 'Couldn’t read this connector. Check Dashboard → Connectors.'
                : publicSourceError(error);
        } finally {
            clearTimeout(timeout);
            if (request === controller) finish();
        }
    }
    return {
        state, grant, users: 0,
        revoke() {
            revoked = true;
            clearTimeout(timer);
            readers.clear();
            request?.abort();
            request = undefined;
            state.rows = [];
            state.values = undefined;
            state.busy = false;
            state.error = '';
        },
        retry() {
            if (revoked) return;
            // A completed action invalidates any read that began before it.
            recent.delete(key);
            request?.abort();
            request = undefined;
            deadline = 0;
            if (connector || tool) state.values = undefined;
            void refresh();
        },
        visible(read: Reader, show: boolean) {
            if (revoked) return;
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
    stop ??= subscribePrivateCacheReset(reset);
    // Only remembered public feeds may be restored. Never retain private
    // connector and tool results, even if a caller passes a grant by mistake.
    if (id.startsWith('connector:') || id.startsWith('tool:')) grant = undefined;
    const key = JSON.stringify([id, grant, minutes]);
    const source = sources.get(key) ?? createSource(key, grant, minutes, id.startsWith('connector:'), id.startsWith('tool:'));
    sources.set(key, source);
    source.users++;
    return {
        state: source.state,
        retry: source.retry,
        visible(show: boolean) { source.visible(read, show); },
        dispose() {
            source.visible(read, false);
            if (!--source.users && sources.get(key) === source) sources.delete(key);
        },
    };
}
