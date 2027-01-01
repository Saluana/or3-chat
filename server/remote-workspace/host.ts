/** Mac-only entry, called after workspace link verification. Never proxy an arbitrary route. */
import type { MessagePipe } from '../../packages/agent-link/src/contract/provider';
import { MAX_BODY_BYTES, MAX_RESPONSE_BYTES } from '../../packages/agent-link/src/contract/limits';
import { workspaceChannel, type Dispatch } from '../../shared/remote-access/workspace';
import { hasSharingSpace, remoteAdmin } from '../admin/remote-registration';
import { localSession } from './loopback';
import { allowed, canRegisterMember, checkIdentity, invitation, MemberInvitationRequired, startOwner, type Identity, type WorkspaceAccess } from './identity';
import { allowRemoteTrustedPlugins, memberPluginNotice } from '../admin/remote-plugins';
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
const memberWrites = new Set([
    'workspace.saveModels', 'plugins.connect', 'plugins.testConnection', 'plugins.get', 'plugins.enable', 'plugins.disable', 'plugins.hide',
    'plugins.values', 'plugins.capability', 'plugins.firstAction', 'auth.signup', 'sync.push',
    'file.presignUpload', 'file.upload', 'router.credentials', 'openai.credentials',
]);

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
    const session = async (signal: AbortSignal, enroll = false, expected = client.identity) => {
        if (access.role === 'owner' && !client.identity) {
            const started = await local.call({ method: 'POST', path: '/api/desktop/remote-owner' },
                event => startOwner(event, access), signal);
            await started.body?.cancel();
            if (started.status === 403) return Response.json({
                statusMessage: 'Allow this device again on your Mac.', pairingRequired: true,
            }, { status: 403 });
            if (!started.ok) return problem(502);
        }
        let checked: Identity | undefined;
        const recovery: { invitationRequired?: boolean } = {};
        const response = await local.call({ method: 'GET', path: '/api/auth/session' }, async event => {
            await guard();
            try { checked = await checkIdentity(event, access, expected, enroll); }
            catch (error) {
                if (error instanceof MemberInvitationRequired) recovery.invitationRequired = true;
                throw error;
            }
        }, signal);
        if (!response.ok || !checked || !active()) {
            await response.body?.cancel();
            if (active() && [401, 403].includes(response.status)) {
                forget(key, client);
                // The reply can still travel on this pipe, but its dispatcher is now retired.
                return Response.json({
                    clientDiscarded: true,
                    ...recovery,
                    statusMessage: recovery.invitationRequired
                        ? 'Ask the host for a new invitation and use your current password.'
                        : 'Sign in again to continue.',
                }, { status: response.status });
            }
            return problem(response.ok ? 401 : response.status, 'Sign in again to continue.');
        }
        const payload = await response.json() as {
            appAccessAllowed?: boolean; session?: { user?: { id: string }; workspace?: { id: string } };
            secretStoreEnabled?: boolean; workspaceItemCapability?: string; explorerCapability?: string;
        };
        if (!payload.appAccessAllowed || payload.session?.user?.id !== checked.user ||
            payload.session.workspace?.id !== checked.workspace || !active()) return problem(403);
        client.identity = checked;
        if (!confirmed) { access.authenticated(); confirmed = true; }
        return Response.json({
            session: { ...payload.session, deploymentAdmin: false }, appAccessAllowed: true,
            remoteTrustedPlugins: allowRemoteTrustedPlugins(access, checked.providerId),
            secretStoreEnabled: payload.secretStoreEnabled, workspaceItemCapability: payload.workspaceItemCapability,
            explorerCapability: payload.explorerCapability, supportsChatLimits: true, supportsWorkspaceModels: true, supportsRemotePlugins: true,
        });
    };
    const resolveInvitation = async (code: unknown, signal: AbortSignal) => {
        let offer: Awaited<ReturnType<typeof invitation>> | undefined;
        const response = await local.call({ method: 'POST', path: '/api/desktop/remote-invite' }, async event => {
            offer = await invitation(event, access, code);
            return { ok: true };
        }, signal);
        await response.body?.cancel();
        if (!response.ok && response.status !== 403) throw new Error('Invitation unavailable');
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
            if (!auth && !client.identity) return problem(401);
            if (access.role === 'member' && memberWrites.has(op) && !hasSharingSpace())
                return problem(507, 'Your host needs to free up space on the Mac.');
            const limit = auth ? 4096 : op === 'chat.stream' ? MAX_RESPONSE_BYTES : MAX_BODY_BYTES;
            const data = op === 'file.upload' ? {} : await readInput(body, limit);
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
                    return Response.json({ session: null, appAccessAllowed: false, memberPluginNotice: memberPluginNotice(access), registrationMode: remoteAdmin()?.mode ?? 'invite_only' });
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
                if (invited && signup === invited.returning) return problem(409, 'Reopen the invitation to continue.');
                const reset = invited?.returning && typeof data.code === 'string' ? data.code : undefined;
                if (reset && (typeof data.newPassword !== 'string' || data.newPassword.length < 8 ||
                    Buffer.byteLength(data.newPassword) > 72 || data.newPassword === data.password))
                    return problem(400, 'Choose a different password with at least 8 characters and at most 72 bytes.');
                if (signup) {
                    if (!canRegisterMember(access, pendingSignups)) return problem(409, 'This Mac has reached its member limit.');
                    pendingSignups++;
                    reservedSignup = true;
                }
                const login = await local.call({
                    path: signup ? '/api/basic-auth/register' : '/api/basic-auth/sign-in', method: 'POST',
                    body: Buffer.from(JSON.stringify({ email, password: data.password,
                        ...(signup ? { confirmPassword: data.password } : {}),
                        ...(invited && signup ? { inviteToken: data.code } : {}) })),
                }, guard, signal);
                await login.body?.cancel();
                if (!login.ok) return problem(login.status, login.status === 429 ? 'Try again in a minute.'
                    : signup ? 'Check your invitation and password, or sign in if you already joined.' : 'Check your email and password.');
                if (!reset) return await session(signal, signup);

                // The provider revokes all previous sessions on password change.
                // Only a new sign-in to the same account may create the new membership pin.
                let verified: Identity | undefined;
                const changed = await local.call({
                    path: '/api/basic-auth/change-password', method: 'POST',
                    body: Buffer.from(JSON.stringify({ currentPassword: data.password,
                        newPassword: data.newPassword, confirmNewPassword: data.newPassword })),
                }, async event => {
                    await guard();
                    verified = await checkIdentity(event, access, undefined, { resetCode: reset, email });
                }, signal);
                await changed.body?.cancel();
                if (!changed.ok || !verified || !active()) return problem(403, 'Ask the host for a new invitation.');
                const renewed = await local.call({
                    path: '/api/basic-auth/sign-in', method: 'POST',
                    body: Buffer.from(JSON.stringify({ email, password: data.newPassword })),
                }, guard, signal);
                await renewed.body?.cancel();
                if (!renewed.ok) return problem(renewed.status, 'Password changed. Ask the host for a fresh invitation.');
                return await session(signal, true, verified);
            }
            const identity = client.identity;
            if (!identity) return problem(401);
            const operation = op === 'file.upload' || op === 'file.download'
                ? files.take(hints.file ?? '', op === 'file.upload', body, data)
                : jsonOperation(op, data, hints, identity);
            if (!operation) return problem(403, 'This action is unavailable remotely.');
            const res = await local.call(operation, async event => {
                await guard();
                await checkIdentity(event, access, identity);
                if (op.startsWith('plugins.')) event.context.remoteTrustedPlugins = allowRemoteTrustedPlugins(access, identity.providerId);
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
    const key = JSON.stringify([access.origin, access.workspaceOrigin, access.revision, access.role, access.deviceId,
        access.role === 'member' ? access.sharingGeneration : null]);
    const now = Date.now();
    for (const [name, record] of clients) {
        if (!record.closePipe && now - record.lastSeen >= inactiveMs) forget(name, record);
    }
    let client = clients.get(key);
    if (client) { clearTimeout(client.expiry); }
    else {
        if (clients.size >= (access.role === 'owner' ? 64 : 56)) return pipe.close();
        client = { local: localSession(access), lastSeen: now, busy: false };
        clients.set(key, client);
    }
    // A real socket can synchronously fire its revoke handler during close().
    // Transfer ownership first so the old handler cannot discard the new session.
    const previous = client.closePipe;
    const channel = workspaceChannel(pipe, dispatcher(key, client, access));
    client.closePipe = channel.close;
    previous?.();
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
