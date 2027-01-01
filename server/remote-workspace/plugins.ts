import { pluginRoutes, type PluginOperation } from '../../shared/remote-access/plugins';
import type { LocalOperation } from './loopback';

export function pluginOperation(op: PluginOperation, data: Record<string, unknown>, workspace: string): LocalOperation | undefined {
    const [method, template] = pluginRoutes[op];
    let path = '/api/' + template;
    if (template.includes(':id')) {
        if (typeof data.id !== 'string' || !/^[a-z0-9][a-z0-9._-]{0,127}$/.test(data.id) || data.id.includes('..')) return;
        path = path.replace(':id', data.id);
    }
    if (op === 'plugins.asset') {
        if (typeof data.digest !== 'string' || !/^sha256-[a-f0-9]{64}$/.test(data.digest) ||
            typeof data.entry !== 'string' || data.entry.length > 1024 ||
            !data.entry.split('/').every(part => /^[a-zA-Z0-9_@-][a-zA-Z0-9_@.-]*$/.test(part))) return;
        path = path.replace(':digest', data.digest).replace(':entry', data.entry);
    }
    // Remote setup always addresses the active release, never an admin candidate.
    if (op === 'plugins.values') path += '?slot=current';
    if (method === 'GET') {
        const params = new URLSearchParams();
        if (op === 'plugins.manifest') params.set('scope', 'enabled');
        else if (data.query) {
            if (typeof data.query !== 'string' || data.query.length > 8192) return;
            for (const [key, value] of new URLSearchParams(data.query)) {
                if (!['pluginIds', 'page', 'category', 'kind', 'search', 'listing', 'media', 'slot', 'documentId'].includes(key)) return;
                params.append(key, value);
            }
        }
        if (op === 'plugins.plan') params.set('slot', 'current');
        return { method, path: params.size ? path + '?' + params.toString() : path };
    }
    const body = data.body;
    if (!body || typeof body !== 'object' || Array.isArray(body)) return;
    if (template.startsWith('shop/') && (!('workspaceId' in body) || body.workspaceId !== workspace)) return;
    return { method, path, headers: { 'x-or3-plugin-intent': 'plugin' }, body: Buffer.from(JSON.stringify(body)) };
}
