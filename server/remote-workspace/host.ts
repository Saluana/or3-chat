/** Mac-only entry, called after workspace link verification. Never proxy an arbitrary route. */
import type { MessagePipe } from '../../packages/agent-link/src/contract/provider';
import { MAX_BODY_BYTES } from '../../packages/agent-link/src/contract/limits';
import { workspaceChannel, type Dispatch } from '../../shared/remote-access/workspace';
import { hasSharingSpace, remoteAdmin } from '../admin/remote-registration';
import { localSession } from './loopback';
import { allowed, canRegisterMember, checkIdentity, invitation, startOwner, type Identity, type WorkspaceAccess } from './identity';
import { fileHandles, jsonOperation } from './operations';

type Client = {
    local: ReturnType<typeof localSession>;
    identity?: Identity;
    lastSeen: number;
    busy: boolean;
    closePipe?: () => void;
    expiry?: ReturnType<typeof setTimeout>;
};
const clients = new Map<string, Client>();
const inactiveMs = 30 * 60 * 1000;
let pendingSignups = 0;
const memberWrites = new Set(['auth.signup', 'sync.push', 'file.presignUpload', 'file.upload', 'router.credentials', 'openai.credentials']);

function forget(key: string, client: Client) {
    if (clients.get(key) === client) clients.delete(key);
    clearTimeout(client.expiry);
    client.identity = undefined;
    client.local.close();
}
function problem(status: number, statusMessage = 'The Mac could not complete this request.') {
    return Response.json({ statusMessage }, { status });
}
async function readInput(body: ReadableStream<Uint8Array>, limit: number) {
    const reader = body.getReader();
    const chunks: Uint8Array[] = [];
    let size = 0;
    for (;;) {
        const next = await reader.read();
        if (next.done) break;
        if ((size += next.value.length) > limit) throw new Error('Request too large');
        chunks.push(next.value);
    }
    const data: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error('Invalid request');
    return data as Record<string, unknown>;
}

function dispatcher(key: string, client: Client, access: WorkspaceAccess): Dispatch {
    const files = fileHandles();
    let confirmed = false;
    const active = () => clients.get(key) === client && allowed(access);
    const guard = async () => { if (!active()) throw new Error('This connection ended'); };
    const { local } = client;
    const session = async (signal: AbortSignal, enroll: boolean | string = false) => {
        if (access.role === 'owner' && !client.identity) {
            const started = await local.call({ method: 'POST', path: '/api/desktop/remote-owner' },
                event => startOwner(event, access), signal);
            await started.body?.cancel();
            if (!started.ok) return problem(403, 'Allow this device again on your Mac.');
        }
        let checked: Identity | undefined;
        const response = await local.call({ method: 'GET', path: '/api/auth/session' }, async event => {
            await guard();
            checked = await checkIdentity(event, access, client.identity, enroll);
        }, signal);
        if (!response.ok || !checked || !active()) {
            await response.body?.cancel();
            if ([401, 403].includes(response.status)) forget(key, client);
            return problem(response.ok ? 401 : response.status, 'Sign in again to continue.');
        }
        const payload = await response.json() as {
            appAccessAllowed?: boolean; session?: { user?: { id: string } };
            secretStoreEnabled?: boolean; workspaceItemCapability?: string; explorerCapability?: string;
        };
        if (!payload.appAccessAllowed || payload.session?.user?.id !== checked.user || !active()) return problem(403);
        client.identity = checked;
        if (!confirmed) { access.authenticated(); confirmed = true; }
        return Response.json({
            session: { ...payload.session, deploymentAdmin: false }, appAccessAllowed: true,
            secretStoreEnabled: payload.secretStoreEnabled, workspaceItemCapability: payload.workspaceItemCapability,
            explorerCapability: payload.explorerCapability,
        });
    };
    const resolveInvitation = async (code: unknown, signal: AbortSignal) => {
        let offer: Awaited<ReturnType<typeof invitation>> | undefined;
        const response = await local.call({ method: 'POST', path: '/api/desktop/remote-invite' }, async event => {
            offer = await invitation(event, access, code);
            return { ok: true };
        }, signal);
        await response.body?.cancel();
        return response.ok ? offer : undefined;
    };
    return async (op, body, hints, caller) => {
        const signal = AbortSignal.any([caller, access.signal]);
        if (!active() || signal.aborted) return problem(403);
        client.lastSeen = Date.now();
        const auth = op.startsWith('auth.') || op.startsWith('session.');
        if (auth && client.busy) return problem(409, 'Sign-in is in progress.');
        if (auth) client.busy = true;
        let reservedSignup = false;
        try {
            if (access.role === 'member' && memberWrites.has(op) && !hasSharingSpace())
                return problem(507, 'Your host needs to free up space on the Mac.');
            const data = op === 'file.upload' ? {} : await readInput(body, auth ? 4096 : MAX_BODY_BYTES);
            if (!active()) return problem(403);
            if (op === 'session.end') {
                try {
                    if (client.identity) {
                        const res = await local.call({ path: '/api/basic-auth/sign-out', method: 'POST', body: Buffer.from('{}') }, guard, signal);
                        await res.body?.cancel();
                    }
                } finally { forget(key, client); }
                return Response.json({ ok: true });
            }
            if (op === 'session.read') {
                if (access.role === 'member' && !client.identity) {
                    return Response.json({ session: null, appAccessAllowed: false, registrationMode: remoteAdmin()?.mode ?? 'invite_only' });
                }
                return await session(signal);
            }
            if (op.startsWith('auth.')) {
                if (access.role !== 'member' || client.identity) return problem(403);
                const mode = remoteAdmin()?.mode ?? 'invite_only';
                const signup = op === 'auth.signup';
                let invited: Awaited<ReturnType<typeof invitation>> | undefined;
                if (signup || op === 'auth.invite' || data.code !== undefined) {
                    if (mode === 'disabled') return problem(403, 'Registration is closed.');
                    if (mode !== 'open' || data.code || op === 'auth.invite') {
                        invited = await resolveInvitation(data.code, signal);
                        if (!invited) return problem(403, 'Ask the host for a new invitation.');
                    }
                    if (op === 'auth.invite') return Response.json(invited);
                }
                const email = typeof data.email === 'string' ? data.email.trim().toLowerCase() : '';
                if (!email || email === access.ownerEmail || (invited && invited.email.toLowerCase() !== email)
                    || typeof data.password !== 'string') return problem(403, 'Check your email and password.');
                if (signup) {
                    if (!canRegisterMember(access, pendingSignups)) return problem(409, 'This Mac has reached its member limit.');
                    pendingSignups++;
                    reservedSignup = true;
                }
                const login = await local.call({
                    path: signup ? '/api/basic-auth/register' : '/api/basic-auth/sign-in', method: 'POST',
                    body: Buffer.from(JSON.stringify({ email, password: data.password,
                        ...(signup ? { confirmPassword: data.password } : {}),
                        ...(invited ? { inviteToken: data.code } : {}) })),
                }, guard, signal);
                await login.body?.cancel();
                if (!login.ok) return problem(login.status, login.status === 429 ? 'Try again in a minute.'
                    : signup ? 'Check your invitation and password, or sign in if you already joined.' : 'Check your email and password.');
                return await session(signal, !signup && invited && typeof data.code === 'string' ? data.code : signup);
            }
            const identity = client.identity;
            if (!identity) return problem(401);
            const operation = op === 'file.upload' || op === 'file.download'
                ? files.take(hints.file ?? '', op === 'file.upload', body)
                : jsonOperation(op, data, hints, identity);
            if (!operation) return problem(403, 'This action is unavailable remotely.');
            const res = await local.call(operation, async event => {
                await guard();
                await checkIdentity(event, access, identity);
                if (access.role === 'member') event.context.remoteMember = true;
                if (op === 'chat.stream') access.activity?.();
            }, signal);
            if (!active()) { await res.body?.cancel(); return problem(403); }
            if (res.ok && (op === 'file.presignUpload' || op === 'file.presignDownload')) {
                return await files.replace(res, op === 'file.presignUpload', data.mime_type);
            }
            if (res.status >= 500) { await res.body?.cancel(); return problem(res.status); }
            return res;
        } catch {
            return problem(502);
        } finally {
            if (reservedSignup) pendingSignups--;
            if (auth) client.busy = false;
        }
    };
}

export async function serveWorkspace(pipe: MessagePipe, access: WorkspaceAccess): Promise<void> {
    if (!allowed(access) || !access.deviceId || !Number.isSafeInteger(access.revision)) return pipe.close();
    const key = JSON.stringify([access.origin, access.revision, access.role, access.deviceId,
        access.role === 'member' ? access.sharingGeneration : null]);
    const now = Date.now();
    for (const [name, record] of clients) {
        if (!record.closePipe && now - record.lastSeen >= inactiveMs) forget(name, record);
    }
    let client = clients.get(key);
    if (client) { clearTimeout(client.expiry); client.closePipe?.(); }
    else {
        if (clients.size >= (access.role === 'owner' ? 64 : 56)) return pipe.close();
        client = { local: localSession(access), lastSeen: now, busy: false };
        clients.set(key, client);
    }
    const channel = workspaceChannel(pipe, dispatcher(key, client, access));
    client.closePipe = channel.close;
    const revoke = () => {
        channel.close();
        if (client.closePipe === channel.close && access.signal.reason !== 'disconnected') forget(key, client);
    };
    access.signal.addEventListener('abort', revoke, { once: true });
    try { await channel.done; }
    finally {
        access.signal.removeEventListener('abort', revoke);
        if (client.closePipe === channel.close) {
            client.closePipe = undefined;
            if (!client.identity || (!allowed(access) && access.signal.reason !== 'disconnected')) forget(key, client);
            else {
                client.lastSeen = Date.now();
                client.expiry = setTimeout(() => forget(key, client), inactiveMs);
                client.expiry.unref();
            }
        }
    }
}
