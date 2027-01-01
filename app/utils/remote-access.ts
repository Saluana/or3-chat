import { useRuntimeConfig } from '#imports';
import { remoteLabel } from '~~/shared/remote-access/hosted';
import { workspaceChannel, type WorkspaceOp, type WorkspaceHints } from '~~/shared/remote-access/workspace';
import type { MessagePipe } from '../../packages/agent-link/src/contract/provider';

export type { WorkspaceOp };
let current: ReturnType<typeof workspaceChannel> | undefined;
let authenticated = false;
let workspaceReady = false;
let supportsChatLimits = false;
let supportsWorkspaceModels = false;
let remote = false;
let supportsRemotePlugins = false;
export function remotePluginsReady() {
    return workspaceReady && authenticated && supportsRemotePlugins && !!current;
}

export function isRemoteAccess(): boolean {
    if (typeof window === 'undefined') return false;
    if (remote) return true;
    const hostname = (window.location as Partial<Location> | undefined)?.hostname;
    if (!hostname?.includes('.')) return false;
    const config = useRuntimeConfig().public;
    return remote = !!(remoteLabel(hostname, String(config.remoteAccessOrigin ?? '')) ||
        remoteLabel(hostname, String(config.remoteWorkspaceOrigin ?? '')));
}

/** The phone can be online while the Mac is asleep or still verifying the workspace. */
export function isRemoteWorkspacePaused() {
    return remote && (!current || !workspaceReady);
}

export function setRemoteTransport(pipe: MessagePipe | null) {
    workspaceReady = false;
    supportsRemotePlugins = false;
    supportsChatLimits = false;
    supportsWorkspaceModels = false;
    const last = current;
    current = pipe ? workspaceChannel(pipe) : undefined;
    last?.close();
    if (current) {
        remote = true;
        const channel = current;
        void channel.done.then(() => { if (current === channel) current = undefined; });
        // The gate must verify the account and workspace before background sync resumes.
        return () => { if (current === channel) workspaceReady = true; };
    }
}
export async function remoteRequest(op: WorkspaceOp, input: unknown, signal?: AbortSignal, hints?: WorkspaceHints) {
    const channel = current;
    // Never queue an operation across an account change. The gate handles reconnects.
    if (!channel) throw new TypeError('The Mac is unavailable.');
    const res = await channel.request(op, input, signal, hints);
    if (current !== channel) {
        await res.body?.cancel();
        throw new TypeError('The Mac connection changed.');
    }
    if (op === 'session.read' || op === 'auth.signin' || op === 'auth.signup') {
        if (res.ok) {
            const result = await res.clone().json() as { session?: { authenticated?: boolean }; supportsRemotePlugins?: boolean; supportsWorkspaceModels?: boolean; supportsChatLimits?: boolean };
            if (channel !== current) throw new TypeError('The Mac connection changed.');
            authenticated = !!result.session?.authenticated;
            supportsRemotePlugins = result.supportsRemotePlugins === true;
            supportsChatLimits = result.supportsChatLimits === true;
            supportsWorkspaceModels = result.supportsWorkspaceModels === true;
        }
    }
    if ((authenticated && res.status === 401 && op === 'session.read') || op === 'session.end') {
        authenticated = false;
        window.dispatchEvent(new Event('or3:remote-session-ended'));
    }
    return res;
}

const routes: Record<string, WorkspaceOp> = {
    '/api/sync/pull': 'sync.pull', '/api/sync/push': 'sync.push',
    '/api/sync/snapshot': 'sync.snapshot', '/api/sync/update-cursor': 'sync.ack',
    '/api/chat/limits': 'chat.limits', '/api/openrouter/stream': 'chat.stream', '/api/openrouter/models': 'router.models',
    '/api/openrouter/credentials': 'router.credentials', '/api/openai/models': 'openai.models',
    '/api/openai/credentials': 'openai.credentials', '/api/storage/policy': 'file.policy',
    '/api/storage/chat-attachment-capability': 'file.chatReferences',
    '/api/storage/presign-upload': 'file.presignUpload', '/api/storage/presign-download': 'file.presignDownload',
    '/api/storage/commit': 'file.commit', '/api/storage/delete': 'file.delete',
    '/api/storage/fs/upload': 'file.upload', '/api/storage/fs/download': 'file.download',
};

/** Opt in only at the workspace API callers. Unrelated requests keep the normal fetch implementation. */
export async function workspaceFetch(input: RequestInfo | URL, init: RequestInit = {}): Promise<Response> {
    if (!isRemoteAccess()) return fetch(input, init);
    if (!workspaceReady) throw new TypeError('The Mac is unavailable.');
    const url = new URL(String(input), location.origin);
    const op = url.pathname === '/api/workspaces/models'
        ? (init.method === 'POST' ? 'workspace.saveModels' : 'workspace.models')
        : routes[url.pathname];
    if (!op || url.origin !== location.origin) throw new TypeError('Unavailable on a remote workspace.');
    // Older hosts close the entire pipe on unknown operations. Allow a single
    // text turn without saving generated images until the Mac is updated.
    if (op === 'chat.limits' && !supportsChatLimits) {
        return Response.json({ toolIterations: 1, generatedImages: 0 });
    }
    if ((op === 'workspace.models' || op === 'workspace.saveModels') && !supportsWorkspaceModels) {
        return Response.json({ statusMessage: 'Update OR3 on the Mac to manage workspace models.' }, { status: 501 });
    }
    const headers = new Headers(init.headers);
    const hints: WorkspaceHints = {
        account: headers.get('x-or3-account') ?? undefined,
        user: headers.get('x-or3-account-id') ?? undefined,
        installation: headers.get('x-or3-sync-installation') ?? undefined,
    };
    if (op === 'file.upload' || op === 'file.download') hints.file = url.searchParams.get('handle') ?? '';
    const payload: unknown = op === 'file.download'
        ? { ranges: true, range: headers.get('range'), validator: headers.get('if-range') }
        : op === 'file.policy' || op === 'chat.limits' || op === 'workspace.models' ? { workspaceId: url.searchParams.get('workspaceId') }
        : typeof init.body === 'string' ? JSON.parse(init.body) : init.body ?? {};
    if (op === 'file.upload' && !(payload instanceof Blob)) throw new TypeError('Invalid file.');
    return remoteRequest(op, payload, init.signal ?? undefined, hints);
}
