import { pluginRoutes, type PluginOperation } from '../../shared/remote-access/plugins';
import { pluginOperation } from './plugins';
import { randomUUID } from 'node:crypto';
import { remoteSyncTables, type WorkspaceHints, type WorkspaceOp } from '../../shared/remote-access/workspace';
import type { LocalOperation } from './loopback';
import type { Identity } from './identity';

const routes: Partial<Record<WorkspaceOp, string>> = {
    'workspace.saveModels': '/api/workspaces/models',
    'sync.pull': '/api/sync/pull', 'sync.push': '/api/sync/push',
    'sync.snapshot': '/api/sync/snapshot', 'sync.ack': '/api/sync/update-cursor',
    'chat.stream': '/api/openrouter/stream',
    'file.chatReferences': '/api/storage/chat-attachment-capability',
    'router.models': '/api/openrouter/models', 'router.credentials': '/api/openrouter/credentials',
    'openai.models': '/api/openai/models', 'openai.credentials': '/api/openai/credentials',
    'file.presignUpload': '/api/storage/presign-upload', 'file.presignDownload': '/api/storage/presign-download',
    'file.commit': '/api/storage/commit', 'file.delete': '/api/storage/delete',
};
const tables = new Set<string>(remoteSyncTables);
function record(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}
export function jsonOperation(op: WorkspaceOp, data: unknown, hints: WorkspaceHints, identity: Identity): LocalOperation | undefined {
    const { user, workspace } = identity;
    if (!record(data) || (hints.user !== undefined && hints.user !== user)) return;
    if (op === 'workspace.saveModels' && data.workspaceId !== workspace) return;
    if (op === 'file.policy' || op === 'chat.limits' || op === 'workspace.models') {
        if (data.workspaceId !== workspace) return;
        const path = op === 'file.policy' ? '/api/storage/policy'
            : op === 'workspace.models' ? '/api/workspaces/models' : '/api/chat/limits';
        return { method: 'GET', path: path + '?workspaceId=' + encodeURIComponent(workspace) };
    }
    if (Object.hasOwn(pluginRoutes, op)) return pluginOperation(op as PluginOperation, data, workspace);
    const path = routes[op];
    if (!path) return;
    const headers: Record<string, string> = { 'x-or3-account-id': user };
    if (op.startsWith('sync.')) {
        if (!record(data.scope) || data.scope.workspaceId !== workspace) return;
        if (hints.installation !== undefined) {
            if (typeof hints.installation !== 'string' || !/^[\x20-\x7e]{1,512}$/.test(hints.installation)) return;
            headers['x-or3-sync-installation'] = hints.installation;
        }
        if (op === 'sync.push') {
            if (!Array.isArray(data.ops) || !data.ops.every(row => record(row) && typeof row.tableName === 'string'
                && tables.has(row.tableName))) return;
        }
        if (op === 'sync.snapshot' || op === 'sync.pull') {
            if (data.tables !== undefined && (!Array.isArray(data.tables) || data.tables.some(table => !tables.has(table)))) return;
            if (!Array.isArray(data.tables) || !data.tables.length) data.tables = [...tables];
        }
    }
    // Attachment preflight takes only files and uses the checked session's workspace.
    if (op === 'file.chatReferences') {
        if (!Array.isArray(data.files)) return;
        return { method: 'POST', path, headers, body: Buffer.from(JSON.stringify({ files: data.files })) };
    } else if (op.startsWith('file.') && data.workspace_id !== workspace) return;
    if (op.endsWith('.credentials')) {
        if (hints.account !== JSON.stringify(['basic-auth', user])) return;
        headers['x-or3-account'] = hints.account;
    }
    // Never let a foreground request become a background job or run tools on the host.
    if (op === 'chat.stream' && (data._background || data._backgroundAdmissionId ||
        (data.tools !== undefined && (!Array.isArray(data.tools) || data.tools.length)))) return;
    return { method: 'POST', path, headers, body: Buffer.from(JSON.stringify(data)) };
}

/** The fs gateway owns the signed URL. A tab gets only a short-lived, pipe-local handle. */
export function fileHandles() {
    const files = new Map<string, { path: string; upload: boolean; until: number; mime?: string }>();
    return {
        async replace(response: Response, upload: boolean, mime: unknown) {
            const json = await response.json() as Record<string, unknown>;
            if (upload && json.reused === true && json.url === '' && typeof json.storageId === 'string') {
                return Response.json({ ...json, headers: undefined });
            }
            const prefix = upload ? '/api/storage/fs/upload' : '/api/storage/fs/download';
            if (typeof json.url !== 'string' || !json.url.startsWith(prefix + '?token=') ||
                typeof json.expiresAt !== 'number' || !Number.isFinite(json.expiresAt) || json.expiresAt <= Date.now()) return new Response(null, { status: 502 });
            for (const [key, file] of files) if (file.until <= Date.now()) files.delete(key);
            if (files.size >= 128) return new Response(null, { status: 429 });
            const id = randomUUID();
            files.set(id, { path: json.url, upload, until: json.expiresAt, mime: typeof mime === 'string' ? mime : undefined });
            return Response.json({ ...json, headers: undefined, url: prefix + '?handle=' + id });
        },
        take(id: string, upload: boolean, body: ReadableStream<Uint8Array>, data: Record<string, unknown>): LocalOperation | undefined {
            const file = files.get(id);
            if (!file || file.upload !== upload || file.until <= Date.now()) return;
            files.delete(id);
            // Older tabs reject unfamiliar response metadata. Only send range headers on opt-in.
            if (!upload && data.ranges === true) {
                const { range, validator } = data;
                const headers: Record<string, string> = {};
                if (range !== null || validator !== null) {
                    // The filesystem provider issues a quoted SHA-256 ETag. Only resume a suffix.
                    if (typeof range !== 'string' || !/^bytes=[1-9]\d{0,9}-$/.test(range) ||
                        typeof validator !== 'string' || !/^"[a-f0-9]{64}"$/.test(validator)) return;
                    headers.range = range;
                    headers['if-range'] = validator;
                }
                return { method: 'GET', path: file.path, downloadRanges: true, headers };
            }
            return { method: upload ? 'PUT' : 'GET', path: file.path, mime: file.mime, body: upload ? body : undefined };
        },
    };
}
