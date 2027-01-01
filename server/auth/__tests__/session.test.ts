import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { H3Event } from 'h3';
import { createInviteToken, hashInviteToken } from '../invite-token';
import { validateInviteRegistration } from '../registration';
import type { AuthWorkspaceStore } from '../store/types';
import { registerAuthProvider } from '../registry';
import type { ProviderSession } from '../types';
import {
    backgroundWorkspaceEvent,
    resolveSessionContext,
    _resetSharedSessionCache,
    invalidateSharedSessionCacheForIdentity,
} from '../session';
import { testRuntimeConfig } from '../../../tests/setup';

const emitWebhookSystemHook = vi.hoisted(() => vi.fn());
vi.mock('../../utils/webhooks/runtime', () => ({ emitWebhookSystemHook }));

const adminCheckerMock = vi.hoisted(() => ({
    checkDeploymentAdmin: vi.fn().mockResolvedValue(false),
}));

const providerGetSessionMock = vi.hoisted(() => vi.fn(async (): Promise<ProviderSession | null> => ({
    provider: 'test-provider',
    user: { id: 'user-1', email: 'user@test.com', displayName: 'User' },
    expiresAt: new Date(Date.now() + 60_000),
    claims: { exp: Math.floor(Date.now() / 1000) + 60 },
})));

const altProviderGetSessionMock = vi.hoisted(() => vi.fn(async () => ({
    provider: 'alt-provider',
    user: { id: 'user-alt', email: 'alt@test.com', displayName: 'Alt' },
    expiresAt: new Date(Date.now() + 60_000),
    claims: { exp: Math.floor(Date.now() / 1000) + 60 },
})));

const authWorkspaceStoreMock = vi.hoisted(() => ({
    getUser: vi.fn().mockResolvedValue(null),
    getOrCreateUser: vi.fn().mockResolvedValue({ userId: 'user-1' }),
    getOrCreateDefaultWorkspace: vi.fn().mockResolvedValue({ workspaceId: 'ws-1', workspaceName: 'Default' }),
    getWorkspaceRole: vi.fn().mockResolvedValue('owner'),
    listUserWorkspaces: vi.fn().mockResolvedValue([{ id: 'ws-1', name: 'Default', role: 'owner' }]),
    listInvites: vi.fn().mockResolvedValue([]),
    validateInvite: vi.fn().mockResolvedValue({ ok: true, role: 'viewer' }),
    acceptInviteAndProvisionUser: vi.fn().mockResolvedValue({
        ok: true,
        userId: 'user-1',
        role: 'viewer',
        createdUser: true,
    }),
    consumeInvite: vi.fn().mockResolvedValue({ ok: true, role: 'viewer' }),
}));

const getAuthWorkspaceStoreMock = vi.hoisted(() => vi.fn(() => authWorkspaceStoreMock));

vi.mock('../deployment-admin', () => ({
    getDeploymentAdminChecker: () => adminCheckerMock,
}));

vi.mock('../store/registry', () => ({
    getAuthWorkspaceStore: getAuthWorkspaceStoreMock as any,
}));

const PROVIDER_ID = 'test-provider';
const ALT_PROVIDER_ID = 'alt-provider';

registerAuthProvider({
    id: PROVIDER_ID,
    create: () => ({
        name: PROVIDER_ID,
        getSession: providerGetSessionMock as any,
    }),
});

registerAuthProvider({
    id: ALT_PROVIDER_ID,
    create: () => ({
        name: ALT_PROVIDER_ID,
        getSession: altProviderGetSessionMock as any,
    }),
});

function makeEvent(headers: Record<string, string> = {}): H3Event {
    const responseHeaders: Record<string, string | string[]> = {};
    return {
        context: {},
        node: {
            req: {
                headers,
                socket: { remoteAddress: '127.0.0.1' },
            },
            res: {
                getHeader(name: string) {
                    return responseHeaders[name.toLowerCase()];
                },
                setHeader(name: string, value: string | string[]) {
                    responseHeaders[name.toLowerCase()] = value;
                },
            },
        },
    } as H3Event;
}

describe('resolveSessionContext provisioning and caching', () => {
    beforeEach(() => {
        _resetSharedSessionCache();

        providerGetSessionMock.mockReset().mockResolvedValue({
            provider: PROVIDER_ID,
            user: { id: 'user-1', email: 'user@test.com', displayName: 'User' },
            expiresAt: new Date(Date.now() + 60_000),
            claims: { exp: Math.floor(Date.now() / 1000) + 60 },
        });

        altProviderGetSessionMock.mockReset().mockResolvedValue({
            provider: ALT_PROVIDER_ID,
            user: { id: 'user-alt', email: 'alt@test.com', displayName: 'Alt' },
            expiresAt: new Date(Date.now() + 60_000),
            claims: { exp: Math.floor(Date.now() / 1000) + 60 },
        });

        authWorkspaceStoreMock.getUser.mockReset().mockResolvedValue(null);
        authWorkspaceStoreMock.getOrCreateUser.mockReset().mockResolvedValue({ userId: 'user-1' });
        authWorkspaceStoreMock.getOrCreateDefaultWorkspace.mockReset().mockResolvedValue({
            workspaceId: 'ws-1',
            workspaceName: 'Default',
        });
        authWorkspaceStoreMock.getWorkspaceRole.mockReset().mockResolvedValue('owner');
        authWorkspaceStoreMock.listInvites.mockReset().mockResolvedValue([]);
        authWorkspaceStoreMock.validateInvite.mockReset().mockResolvedValue({
            ok: true,
            role: 'viewer',
        });
        authWorkspaceStoreMock.acceptInviteAndProvisionUser.mockReset().mockResolvedValue({
            ok: true,
            userId: 'user-1',
            role: 'viewer',
            createdUser: true,
        });
        authWorkspaceStoreMock.consumeInvite.mockReset().mockResolvedValue({
            ok: true,
            role: 'viewer',
        });
        getAuthWorkspaceStoreMock.mockReset().mockReturnValue(authWorkspaceStoreMock);

        adminCheckerMock.checkDeploymentAdmin.mockReset().mockResolvedValue(false);

        testRuntimeConfig.value = {
            ...testRuntimeConfig.value,
            auth: {
                ...testRuntimeConfig.value.auth,
                enabled: true,
                provider: PROVIDER_ID,
                autoProvision: true,
                registrationMode: undefined,
                invite: undefined,
                sessionProvisioningFailure: 'throw',
            },
            public: {
                ...testRuntimeConfig.value.public,
                sync: { provider: 'convex' },
            },
        };
    });

    it('initializes Nitro and the authorized session for direct worker calls', async () => {
        const job = {
            id: 'job-1', userId: 'user-1', syncProviderId: 'convex',
            execution: {
                workspaceId: 'ws-1',
                media: { provider: PROVIDER_ID, providerUserId: 'user-1' },
            },
        } as import('../../utils/background-jobs/types').BackgroundJob;
        const { event, session } = await backgroundWorkspaceEvent(job);

        expect(event.context.nitro).toMatchObject({ errors: [] });
        expect(await resolveSessionContext(event)).toBe(session);
        const start = vi.fn((_: H3Event, current: typeof session) => current.workspace?.name);
        const next = await backgroundWorkspaceEvent(job, undefined, { previous: session, start });
        expect(start).toHaveBeenCalledOnce();
        expect(await resolveSessionContext(next.event)).toBe(next.session);
        authWorkspaceStoreMock.listUserWorkspaces.mockResolvedValueOnce([{ id: 'ws-1', name: 'Renamed', role: 'owner' }]);
        const renamed = await backgroundWorkspaceEvent(job, undefined, { previous: session, start });
        expect(renamed.reads).toBe('Renamed');
        expect(start).toHaveBeenCalledTimes(3);
        authWorkspaceStoreMock.listUserWorkspaces.mockResolvedValueOnce([]);
        await expect(backgroundWorkspaceEvent(job, undefined, { previous: session, start })).rejects.toMatchObject({ statusCode: 403 });
        expect(providerGetSessionMock).not.toHaveBeenCalled();
    });

    it('emits user creation only for the winner when two lookups miss the identity', async () => {
        emitWebhookSystemHook.mockClear();
        authWorkspaceStoreMock.getOrCreateUser
            .mockResolvedValueOnce({ userId: 'user-1', createdUser: true })
            .mockResolvedValueOnce({ userId: 'user-1', createdUser: false });
        const results = await Promise.all([resolveSessionContext(makeEvent()), resolveSessionContext(makeEvent())]);
        expect(results.map(session => session.user?.id)).toEqual(['user-1', 'user-1']);
        expect(authWorkspaceStoreMock.getOrCreateUser).toHaveBeenCalledTimes(2);
        expect(emitWebhookSystemHook).toHaveBeenCalledOnce();
        expect(emitWebhookSystemHook).toHaveBeenCalledWith('auth.user:action:created', expect.objectContaining({ userId: 'user-1' }));
    });

    it('checks durable closure on request and cross-request caches, including requests already in flight', async () => {
        const { registerDeletionService } = await import('../../utils/account-deletion/registry');
        let closed = false;
        const release = registerDeletionService({
            accepting: false, isClosed: () => closed, identityClosed: () => closed,
            preview: vi.fn(), confirm: vi.fn(),
        });
        try {
            const first = makeEvent();
            expect((await resolveSessionContext(first)).authenticated).toBe(true);
            closed = true;
            await expect(resolveSessionContext(first)).rejects.toMatchObject({ statusCode: 401 });
            await expect(resolveSessionContext(makeEvent())).rejects.toMatchObject({ statusCode: 401 });
            _resetSharedSessionCache();
            closed = false;
            authWorkspaceStoreMock.getUser.mockImplementationOnce(async () => { closed = true; return null; });
            await expect(resolveSessionContext(makeEvent())).rejects.toMatchObject({ statusCode: 401 });
            expect(authWorkspaceStoreMock.getOrCreateUser).toHaveBeenCalledTimes(1);
        } finally { release(); }
    });

    it('returns unauthenticated when sessionProvisioningFailure=unauthenticated', async () => {
        testRuntimeConfig.value = {
            ...testRuntimeConfig.value,
            auth: {
                ...testRuntimeConfig.value.auth,
                sessionProvisioningFailure: 'unauthenticated',
            },
        };

        authWorkspaceStoreMock.getOrCreateDefaultWorkspace.mockRejectedValueOnce(new Error('boom'));

        const session = await resolveSessionContext(makeEvent());
        expect(session.authenticated).toBe(false);
    });

    it('throws 503 when sessionProvisioningFailure=service-unavailable', async () => {
        testRuntimeConfig.value = {
            ...testRuntimeConfig.value,
            auth: {
                ...testRuntimeConfig.value.auth,
                sessionProvisioningFailure: 'service-unavailable',
            },
        };

        authWorkspaceStoreMock.getOrCreateDefaultWorkspace.mockRejectedValueOnce(new Error('boom'));

        await expect(resolveSessionContext(makeEvent())).rejects.toMatchObject({ statusCode: 503 });
    });

    it('reports a provider outage as retryable without caching a signed-out result', async () => {
        providerGetSessionMock.mockRejectedValueOnce(new Error('identity service unavailable'));
        await expect(resolveSessionContext(makeEvent())).rejects.toMatchObject({
            statusCode: 503,
        });
        const recovered = await resolveSessionContext(makeEvent());
        expect(recovered.authenticated).toBe(true);
        expect(providerGetSessionMock).toHaveBeenCalledTimes(2);
    });

    it('keeps an absent provider session unauthenticated', async () => {
        providerGetSessionMock.mockResolvedValueOnce(null);
        await expect(resolveSessionContext(makeEvent())).resolves.toEqual({
            authenticated: false,
        });
    });

    it('throws original error when sessionProvisioningFailure=throw', async () => {
        authWorkspaceStoreMock.getOrCreateDefaultWorkspace.mockRejectedValueOnce(new Error('boom'));

        await expect(resolveSessionContext(makeEvent())).rejects.toThrow('boom');
    });

    it('denies unknown users when registration is disabled', async () => {
        testRuntimeConfig.value = {
            ...testRuntimeConfig.value,
            auth: {
                ...testRuntimeConfig.value.auth,
                autoProvision: false,
            },
        };

        await expect(resolveSessionContext(makeEvent())).rejects.toMatchObject({
            statusCode: 403,
            statusMessage: 'Registration is currently disabled. Please contact an administrator.',
        });
        expect(authWorkspaceStoreMock.getOrCreateUser).not.toHaveBeenCalled();
    });

    it('does not provision a user before invite-only email validation passes', async () => {
        const inviteToken = createInviteToken(
            {
                workspaceId: 'ws-1',
                email: 'user@test.com',
                exp: Math.floor(Date.now() / 1000) + 3600,
            },
            'invite-secret'
        );

        testRuntimeConfig.value = {
            ...testRuntimeConfig.value,
            auth: {
                ...testRuntimeConfig.value.auth,
                registrationMode: 'invite_only',
                invite: {
                    tokenSecret: 'invite-secret',
                },
            },
        };
        providerGetSessionMock.mockResolvedValueOnce({
            provider: PROVIDER_ID,
            user: {
                id: 'user-1',
                email: 'other@test.com',
                displayName: 'User',
            },
            expiresAt: new Date(Date.now() + 60_000),
            claims: { exp: Math.floor(Date.now() / 1000) + 60 },
        });
        await expect(
            resolveSessionContext(
                makeEvent({
                    'x-or3-invite-token': inviteToken,
                })
            )
        ).rejects.toMatchObject({
            statusCode: 403,
            statusMessage: 'This invitation is for a different email address. Check for typos or use the email that received the invite.',
        });
        expect(authWorkspaceStoreMock.getOrCreateUser).not.toHaveBeenCalled();
        expect(authWorkspaceStoreMock.acceptInviteAndProvisionUser).not.toHaveBeenCalled();
        expect(authWorkspaceStoreMock.consumeInvite).not.toHaveBeenCalled();
    });

    it('atomically provisions an invited user without the legacy split flow', async () => {
        const inviteToken = createInviteToken(
            {
                workspaceId: 'ws-invite',
                email: 'USER@test.com',
                exp: Math.floor(Date.now() / 1000) + 3600,
            },
            'invite-secret'
        );

        testRuntimeConfig.value = {
            ...testRuntimeConfig.value,
            auth: {
                ...testRuntimeConfig.value.auth,
                registrationMode: 'invite_only',
                invite: { tokenSecret: 'invite-secret' },
            },
        };
        authWorkspaceStoreMock.acceptInviteAndProvisionUser.mockResolvedValueOnce({
            ok: true,
            userId: 'internal-invite-user',
            role: 'viewer',
            createdUser: true,
        });
        authWorkspaceStoreMock.getOrCreateDefaultWorkspace.mockResolvedValueOnce({
            workspaceId: 'ws-invite',
            workspaceName: 'Invited workspace',
        });
        authWorkspaceStoreMock.getWorkspaceRole.mockResolvedValueOnce('viewer');

        const session = await resolveSessionContext(
            makeEvent({ 'x-or3-invite-token': inviteToken })
        );

        expect(session.user?.id).toBe('internal-invite-user');
        expect(authWorkspaceStoreMock.acceptInviteAndProvisionUser).toHaveBeenCalledWith({
            provider: PROVIDER_ID,
            providerUserId: 'user-1',
            email: 'user@test.com',
            displayName: 'User',
            workspaceId: 'ws-invite',
            tokenHash: hashInviteToken(inviteToken),
        });
        expect(authWorkspaceStoreMock.getOrCreateUser).not.toHaveBeenCalled();
        expect(authWorkspaceStoreMock.listInvites).not.toHaveBeenCalled();
        expect(authWorkspaceStoreMock.consumeInvite).not.toHaveBeenCalled();
    });

    it('never applies ambient team invitations through a store that would select the shared workspace', async () => {
        const invite = createInviteToken({
            workspaceId: 'team', email: 'user@test.com', exp: Math.floor(Date.now() / 1000) + 600,
        }, 'invite-secret');
        testRuntimeConfig.value.auth = { ...testRuntimeConfig.value.auth, registrationMode: 'invite_only', invite: { tokenSecret: 'invite-secret' } };
        await expect(resolveSessionContext(makeEvent({ cookie: `or3_invite_token=${invite}` }))).rejects.toMatchObject({ statusCode: 503 });
        expect(authWorkspaceStoreMock.acceptInviteAndProvisionUser).not.toHaveBeenCalled();
        expect(authWorkspaceStoreMock.getOrCreateUser).not.toHaveBeenCalled();
    });

    it.each(['form', 'header'] as const)('carries the %s workspace choice from preflight into the first session', async (source) => {
        const email = 'user@test.com';
        const token = createInviteToken({ workspaceId: 'team', email, exp: Math.floor(Date.now() / 1000) + 600 }, 'invite-secret');
        testRuntimeConfig.value.auth = { ...testRuntimeConfig.value.auth, registrationMode: 'invite_only', invite: { tokenSecret: 'invite-secret' } };
        const store = {
            ...authWorkspaceStoreMock,
            acceptInviteWithPersonalWorkspace: vi.fn().mockResolvedValue({
                ok: true, userId: 'user-1', role: 'viewer', createdUser: true,
                personalWorkspace: { workspaceId: 'private', workspaceName: 'My Workspace' },
            }),
        };
        getAuthWorkspaceStoreMock.mockReturnValue(store);
        store.getOrCreateDefaultWorkspace.mockResolvedValue({ workspaceId: 'team', workspaceName: 'Invited team' });
        const decision = await validateInviteRegistration({
            event: makeEvent(source === 'header' ? { 'x-or3-invite-token': token } : {}),
            store: store as unknown as AuthWorkspaceStore, mode: 'invite_only', email, inviteToken: token,
        });
        if (!decision.allowed || !decision.invite) throw new Error('Expected successful invite preflight');
        const event = makeEvent({ cookie: `or3_invite_token=${decision.invite.cookieValue ?? token}` });
        const session = await resolveSessionContext(event);
        expect(session.workspace?.id).toBe(source === 'header' ? 'team' : 'private');
        expect(store.acceptInviteAndProvisionUser).toHaveBeenCalledTimes(source === 'header' ? 1 : 0);
        expect(store.acceptInviteWithPersonalWorkspace).toHaveBeenCalledTimes(source === 'form' ? 1 : 0);
    });

    it.each(['open', 'invite_only'] as const)('binds a retained team link to its recipient during %s registration', async (mode) => {
        const token = createInviteToken({ workspaceId: 'team', email: 'intended@test.com', exp: Math.floor(Date.now() / 1000) + 600 }, 'invite-secret');
        const headers = { cookie: `or3_invite_token=${token}` };
        const store = { ...authWorkspaceStoreMock, acceptInviteWithPersonalWorkspace: vi.fn() };
        getAuthWorkspaceStoreMock.mockReturnValue(store);
        testRuntimeConfig.value.auth = { ...testRuntimeConfig.value.auth, registrationMode: mode, invite: { tokenSecret: 'invite-secret' } };
        const event = makeEvent(headers);
        const decision = await validateInviteRegistration({ event, store: store as unknown as AuthWorkspaceStore, mode, email: 'user@test.com' });
        if (mode === 'open') {
            expect(decision).toEqual({ allowed: true, mode, invite: null });
            expect(String(event.node.res.getHeader('set-cookie'))).toMatch(/^or3_invite_token=; Max-Age=0/);
            expect((await resolveSessionContext(makeEvent(headers))).workspace?.id).toBe('ws-1');
        } else {
            expect(decision).toMatchObject({ allowed: false, reason: 'invite_email_mismatch' });
            await expect(resolveSessionContext(makeEvent(headers))).rejects.toMatchObject({ statusCode: 403 });
        }
        expect(store.acceptInviteAndProvisionUser).not.toHaveBeenCalled();
        expect(store.acceptInviteWithPersonalWorkspace).not.toHaveBeenCalled();
        expect(store.validateInvite).not.toHaveBeenCalled();
    });

    it('releases a revoked team cookie so the next ordinary open signup can proceed', async () => {
        const email = 'user@test.com';
        const token = createInviteToken({ workspaceId: 'team', email, exp: Math.floor(Date.now() / 1000) + 600 }, 'invite-secret');
        const headers = { cookie: `or3_invite_token=${token}` };
        const store = { ...authWorkspaceStoreMock, acceptInviteWithPersonalWorkspace: vi.fn().mockResolvedValue({ ok: false, reason: 'revoked' }) };
        store.validateInvite.mockResolvedValue({ ok: false, reason: 'revoked' });
        getAuthWorkspaceStoreMock.mockReturnValue(store);
        testRuntimeConfig.value.auth = { ...testRuntimeConfig.value.auth, registrationMode: 'open', invite: { tokenSecret: 'invite-secret' } };
        const register = makeEvent(headers);
        const decision = await validateInviteRegistration({ event: register, store: store as unknown as AuthWorkspaceStore, mode: 'open', email });
        expect(decision).toMatchObject({ allowed: false, reason: 'invite_invalid' });
        expect(String(register.node.res.getHeader('set-cookie'))).toMatch(/^or3_invite_token=; Max-Age=0/);
        const first = makeEvent(headers);
        await expect(resolveSessionContext(first)).rejects.toMatchObject({ statusCode: 403 });
        expect(String(first.node.res.getHeader('set-cookie'))).toMatch(/^or3_invite_token=; Max-Age=0/);
        expect((await resolveSessionContext(makeEvent())).workspace?.id).toBe('ws-1');
    });

    it('refreshes a warm member session immediately when the admin deletes its active workspace', async () => {
        const { changeWorkspaceDeletion } = await import('../../admin/workspace-lifecycle');
        const registry = await import('../../admin/stores/registry');
        const first = await resolveSessionContext(makeEvent());
        expect(first.workspace?.id).toBe('ws-1');
        const store = vi.spyOn(registry, 'getWorkspaceAccessStore').mockReturnValue({
            softDeleteWorkspace: async () => {
                authWorkspaceStoreMock.getOrCreateDefaultWorkspace.mockResolvedValue({ workspaceId: 'remaining', workspaceName: 'Remaining' });
            },
        } as unknown as ReturnType<typeof registry.getWorkspaceAccessStore>);
        try {
            const event = makeEvent();
            event.context.params = { id: 'ws-1' };
            await changeWorkspaceDeletion(event, { principal: { kind: 'super_admin', username: 'operator' } }, 'delete');
            expect((await resolveSessionContext(makeEvent())).workspace?.id).toBe('remaining');
        } finally {
            store.mockRestore();
        }
    });

    it('provisions the bootstrap owner on first sign-in without an invite', async () => {
        testRuntimeConfig.value = {
            ...testRuntimeConfig.value,
            auth: {
                ...testRuntimeConfig.value.auth,
                registrationMode: 'invite_only',
                invite: { tokenSecret: 'invite-secret' },
                bootstrapEmail: 'owner@example.com',
            },
        };
        providerGetSessionMock.mockResolvedValueOnce({
            provider: PROVIDER_ID,
            user: {
                id: 'owner-1',
                email: 'owner@example.com',
                displayName: 'Owner',
            },
            expiresAt: new Date(Date.now() + 60_000),
            claims: { exp: Math.floor(Date.now() / 1000) + 60 },
        });
        authWorkspaceStoreMock.getOrCreateUser.mockResolvedValueOnce({
            userId: 'internal-owner',
        });
        authWorkspaceStoreMock.getOrCreateDefaultWorkspace.mockResolvedValueOnce({
            workspaceId: 'ws-owner',
            workspaceName: 'Owner workspace',
        });
        authWorkspaceStoreMock.getWorkspaceRole.mockResolvedValueOnce('owner');

        const session = await resolveSessionContext(makeEvent());

        expect(session.user?.id).toBe('internal-owner');
        expect(authWorkspaceStoreMock.getOrCreateUser).toHaveBeenCalledWith({
            provider: PROVIDER_ID,
            providerUserId: 'owner-1',
            email: 'owner@example.com',
            displayName: 'Owner',
        });
        expect(authWorkspaceStoreMock.acceptInviteAndProvisionUser).not.toHaveBeenCalled();
    });

    it('still denies a non-owner identity on invite-only deployments', async () => {
        testRuntimeConfig.value = {
            ...testRuntimeConfig.value,
            auth: {
                ...testRuntimeConfig.value.auth,
                registrationMode: 'invite_only',
                invite: { tokenSecret: 'invite-secret' },
                bootstrapEmail: 'owner@example.com',
            },
        };
        providerGetSessionMock.mockResolvedValueOnce({
            provider: PROVIDER_ID,
            user: {
                id: 'attacker-1',
                email: 'attacker@example.com',
                displayName: 'Attacker',
            },
            expiresAt: new Date(Date.now() + 60_000),
            claims: { exp: Math.floor(Date.now() / 1000) + 60 },
        });

        await expect(resolveSessionContext(makeEvent())).rejects.toMatchObject({
            statusCode: 403,
            statusMessage: 'A valid invite is required to register.',
            data: { code: 'invite_required' },
        });
        expect(authWorkspaceStoreMock.getOrCreateUser).not.toHaveBeenCalled();
        expect(authWorkspaceStoreMock.acceptInviteAndProvisionUser).not.toHaveBeenCalled();
    });

    it('does not create an internal user when atomic invite provisioning rejects', async () => {
        const inviteToken = createInviteToken(
            {
                workspaceId: 'ws-invite',
                email: 'user@test.com',
                exp: Math.floor(Date.now() / 1000) + 3600,
            },
            'invite-secret'
        );

        testRuntimeConfig.value = {
            ...testRuntimeConfig.value,
            auth: {
                ...testRuntimeConfig.value.auth,
                registrationMode: 'invite_only',
                invite: { tokenSecret: 'invite-secret' },
            },
        };
        authWorkspaceStoreMock.acceptInviteAndProvisionUser.mockResolvedValueOnce({
            ok: false,
            reason: 'already_used',
        });

        await expect(
            resolveSessionContext(makeEvent({ 'x-or3-invite-token': inviteToken }))
        ).rejects.toMatchObject({ statusCode: 403 });
        expect(authWorkspaceStoreMock.getOrCreateUser).not.toHaveBeenCalled();
        expect(authWorkspaceStoreMock.getOrCreateDefaultWorkspace).not.toHaveBeenCalled();
    });

    it('returns unauthenticated when provider is not registered', async () => {
        testRuntimeConfig.value = {
            ...testRuntimeConfig.value,
            auth: {
                ...testRuntimeConfig.value.auth,
                provider: 'missing-provider',
            },
        };

        const event = makeEvent();
        const first = await resolveSessionContext(event);
        const second = await resolveSessionContext(event);

        expect(first).toEqual({ authenticated: false });
        expect(second).toEqual({ authenticated: false });
    });

    it('isolates request cache by provider and request id', async () => {
        const event = makeEvent();

        await resolveSessionContext(event);
        await resolveSessionContext(event);
        expect(providerGetSessionMock).toHaveBeenCalledTimes(1);

        testRuntimeConfig.value = {
            ...testRuntimeConfig.value,
            auth: {
                ...testRuntimeConfig.value.auth,
                provider: ALT_PROVIDER_ID,
            },
        };

        const altSession = await resolveSessionContext(event);
        expect(altSession.provider).toBe(ALT_PROVIDER_ID);
        expect(altProviderGetSessionMock).toHaveBeenCalledTimes(1);

        await resolveSessionContext(makeEvent());
        expect(altProviderGetSessionMock).toHaveBeenCalledTimes(2);
    });

    it('reuses workspace provisioning from shared cache across requests', async () => {
        testRuntimeConfig.value = {
            ...testRuntimeConfig.value,
            auth: {
                ...testRuntimeConfig.value.auth,
                sessionCacheTtlMs: 10_000,
            },
        };

        await resolveSessionContext(makeEvent());
        await resolveSessionContext(makeEvent());

        expect(authWorkspaceStoreMock.getOrCreateUser).toHaveBeenCalledTimes(1);
        expect(authWorkspaceStoreMock.getOrCreateDefaultWorkspace).toHaveBeenCalledTimes(1);
        expect(authWorkspaceStoreMock.getWorkspaceRole).toHaveBeenCalledTimes(1);
    });

    it('uses internal user id in session and preserves provider user id', async () => {
        authWorkspaceStoreMock.getOrCreateUser.mockResolvedValueOnce({
            userId: 'internal-user-42',
        });

        const session = await resolveSessionContext(makeEvent());

        expect(session.authenticated).toBe(true);
        expect(session.user?.id).toBe('internal-user-42');
        expect(session.providerUserId).toBe('user-1');
    });

    it('expires shared cache entries after ttl', async () => {
        vi.useFakeTimers();

        testRuntimeConfig.value = {
            ...testRuntimeConfig.value,
            auth: {
                ...testRuntimeConfig.value.auth,
                sessionCacheTtlMs: 100,
            },
        };

        await resolveSessionContext(makeEvent());
        vi.advanceTimersByTime(150);
        await resolveSessionContext(makeEvent());

        expect(authWorkspaceStoreMock.getOrCreateUser).toHaveBeenCalledTimes(2);
        vi.useRealTimers();
    });

    it('invalidates shared cache entries for a specific identity', async () => {
        testRuntimeConfig.value = {
            ...testRuntimeConfig.value,
            auth: {
                ...testRuntimeConfig.value.auth,
                sessionCacheTtlMs: 10_000,
            },
        };

        const beforeInvalidation = await resolveSessionContext(makeEvent());

        invalidateSharedSessionCacheForIdentity({
            provider: PROVIDER_ID,
            providerUserId: 'user-1',
        });

        const afterInvalidation = await resolveSessionContext(makeEvent());

        expect(authWorkspaceStoreMock.getOrCreateUser).toHaveBeenCalledTimes(2);
        expect(authWorkspaceStoreMock.getOrCreateDefaultWorkspace).toHaveBeenCalledTimes(2);
        expect(authWorkspaceStoreMock.getWorkspaceRole).toHaveBeenCalledTimes(2);
        expect(beforeInvalidation.authorizationRevision).toBe(0);
        expect(afterInvalidation.authorizationRevision).toBeGreaterThan(
            beforeInvalidation.authorizationRevision ?? 0
        );
    });

    it('throws when workspace store for provider is missing', async () => {
        testRuntimeConfig.value = {
            ...testRuntimeConfig.value,
            sync: {
                ...testRuntimeConfig.value.sync,
                provider: 'missing-store',
            },
            public: {
                ...testRuntimeConfig.value.public,
                sync: { provider: 'missing-store' },
            },
        };
        getAuthWorkspaceStoreMock.mockReturnValueOnce(null as any);

        await expect(resolveSessionContext(makeEvent())).rejects.toThrow('missing-store');
    });

    it.each(['identity', 'store', 'global'] as const)('an in-flight resolution cannot restore a revoked role after %s invalidation', async (scope) => {
        testRuntimeConfig.value.sync = { provider: 'convex' } as any;
        let resume!: () => void;
        let reached!: () => void;
        const paused = new Promise<void>((resolve) => { reached = resolve; });
        const barrier = new Promise<void>((resolve) => { resume = resolve; });
        adminCheckerMock.checkDeploymentAdmin.mockImplementationOnce(async () => {
            reached();
            await barrier;
            return false;
        });
        const inFlight = resolveSessionContext(makeEvent());
        await paused; // The old owner role has been read; cache publication is pending.
        authWorkspaceStoreMock.getWorkspaceRole.mockResolvedValue('viewer');
        invalidateSharedSessionCacheForIdentity(scope === 'identity'
            ? { provider: PROVIDER_ID, providerUserId: 'user-1', storeId: 'convex' }
            : scope === 'store' ? { storeId: 'convex' } : {});
        const newer = await resolveSessionContext(makeEvent());
        expect(newer.role).toBe('viewer');
        resume();
        expect((await inFlight).role).toBe('viewer');
        const freshRequest = await resolveSessionContext(makeEvent());
        expect(freshRequest.role).toBe('viewer');
        expect(freshRequest.authorizationRevision).toBe(newer.authorizationRevision);
    });

    it('bounds retries during authorization churn without treating it as logout', async () => {
        testRuntimeConfig.value.sync = { provider: 'convex' } as any;
        testRuntimeConfig.value.auth.sessionProvisioningFailure = 'unauthenticated';
        adminCheckerMock.checkDeploymentAdmin.mockImplementation(async () => {
            invalidateSharedSessionCacheForIdentity({ storeId: 'convex' });
            return false;
        });
        await expect(resolveSessionContext(makeEvent())).rejects.toMatchObject({ statusCode: 503 });
        expect(adminCheckerMock.checkDeploymentAdmin.mock.calls.length).toBeLessThanOrEqual(3);
        adminCheckerMock.checkDeploymentAdmin.mockResolvedValue(false);
        expect((await resolveSessionContext(makeEvent())).authenticated).toBe(true);
    });

    it('handles deployment admin checker failures via provisioning policy', async () => {
        adminCheckerMock.checkDeploymentAdmin.mockRejectedValueOnce(new Error('admin check failed'));

        await expect(resolveSessionContext(makeEvent())).rejects.toThrow('admin check failed');

        testRuntimeConfig.value = {
            ...testRuntimeConfig.value,
            auth: {
                ...testRuntimeConfig.value.auth,
                sessionProvisioningFailure: 'unauthenticated',
            },
        };
        adminCheckerMock.checkDeploymentAdmin.mockRejectedValueOnce(new Error('admin check failed'));

        const session = await resolveSessionContext(makeEvent());
        expect(session.authenticated).toBe(false);
    });
});
