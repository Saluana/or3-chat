import { createFetch } from 'ofetch';
import { pluginOperations, pluginRoutes } from '~~/shared/remote-access/plugins';
import { isRemoteAccess, isRemoteWorkspacePaused, remotePluginsReady, remoteRequest } from './remote-access';

// Opt in at the shop and portable runtime only. Keep the Nuxt fetch implementation
// (including its type inference and interceptors) on ordinary workspaces.
let remoteApi: ReturnType<typeof createFetch> | undefined;
export function pluginApi<T>(local: T): T {
    if (!isRemoteAccess()) return local;
    remoteApi ??= createFetch({ fetch: pluginFetch, defaults: { retry: 0 } });
    return remoteApi as T;
}

const matchers = pluginOperations.map(op => {
    const [method, template] = pluginRoutes[op];
    const pattern = template.replace(':id', '([^/]+)').replace(':digest', '([^/]+)').replace(':entry', '(.+)');
    return { op, method, matcher: new RegExp('^' + pattern + '$') };
});

export async function pluginFetch(input: RequestInfo | URL, init: RequestInit = {}): Promise<Response> {
    if (!isRemoteAccess()) return fetch(input, init);
    if (!remotePluginsReady()) return Response.json({
        data: { code: 'remote_plugins_unavailable' },
        statusMessage: isRemoteWorkspacePaused() ? 'Reconnect to the Mac to use plugins.' : 'Update OR3 on the Mac to use plugins.',
    }, { status: 503 });
    const url = new URL(String(input), location.origin);
    if (url.origin !== location.origin || !url.pathname.startsWith('/api/')) throw new TypeError('Invalid plugin request.');
    const path = url.pathname.slice(5);
    for (const { op, method, matcher } of matchers) {
        if (method !== (init.method ?? 'GET')) continue;
        const match = matcher.exec(path);
        if (!match) continue;
        const [, id, digest, entry] = match;
        return remoteRequest(op, {
            id, digest, entry: entry && decodeURIComponent(entry), query: url.search,
            body: typeof init.body === 'string' ? JSON.parse(init.body) as unknown : undefined,
        }, init.signal ?? undefined);
    }
    throw new TypeError('Unavailable on a remote workspace.');
}
