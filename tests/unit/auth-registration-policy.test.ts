import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { H3Event } from 'h3';
import {
    evaluateUnknownUserRegistration,
    validateInviteRegistration,
    resolveRegistrationMode,
} from '../../server/auth/registration';
import { createInviteToken, resolveTeamInviteSelectionCookie } from '../../server/auth/invite-token';

vi.mock('#imports', () => ({
    useRuntimeConfig: () => ({
        auth: {
            invite: {
                tokenSecret: 'invite-secret',
            },
        },
    }),
}));

const mockStore = {
    getOrCreateUser: async () => ({ userId: 'u1' }),
    getOrCreateDefaultWorkspace: async () => ({ workspaceId: 'w1', workspaceName: 'W' }),
    getWorkspaceRole: async () => 'owner' as const,
    listUserWorkspaces: async () => [],
    createWorkspace: async () => ({ workspaceId: 'w1' }),
    updateWorkspace: async () => {},
    removeWorkspace: async () => {},
    setActiveWorkspace: async () => {},
    consumeInvite: async () => ({ ok: true as const, role: 'viewer' as const }),
    acceptInviteWithPersonalWorkspace: async () => ({
        ok: true as const,
        userId: 'u1',
        workspaceId: 'private-w1',
        role: 'owner' as const,
        created: true,
    }),
};

function makeEvent(): H3Event {
    return {
        node: {
            req: {
                headers: {},
            },
        },
        context: {},
    } as unknown as H3Event;
}

describe('auth registration policy', () => {
    beforeEach(() => {
        vi.clearAllMocks();
    });

    it('resolves explicit registration mode', () => {
        const mode = resolveRegistrationMode({
            auth: {
                registrationMode: 'invite_only',
                autoProvision: true,
            },
        } as any);
        expect(mode).toBe('invite_only');
    });

    it('falls back to legacy autoProvision', () => {
        expect(
            resolveRegistrationMode({ auth: { autoProvision: true } } as any)
        ).toBe('open');
        expect(
            resolveRegistrationMode({ auth: { autoProvision: false } } as any)
        ).toBe('disabled');
    });

    it('allows open mode', async () => {
        const decision = await evaluateUnknownUserRegistration({
            event: makeEvent(),
            store: mockStore as any,
            mode: 'open',
        });
        expect(decision.allowed).toBe(true);
    });

    it.each(['link', 'selected workspace'] as const)('expires a retained %s invite after key rotation so open signup can retry', async (kind) => {
        const token = createInviteToken(
            { workspaceId: 'team', email: 'test@example.com', exp: Math.floor(Date.now() / 1000) + 3600 },
            'previous-invite-secret',
        );
        const event = makeEvent();
        const cookie = kind === 'link' ? token : resolveTeamInviteSelectionCookie(token, 'previous-invite-secret', undefined, true);
        event.node.req.headers.cookie = `or3_invite_token=${cookie}`;
        const setHeader = vi.fn();
        event.node.res = { getHeader: vi.fn(), setHeader } as unknown as H3Event['node']['res'];
        const input = { event, store: mockStore as any, mode: 'open' as const, email: 'test@example.com' };

        expect(await validateInviteRegistration(input)).toMatchObject({ allowed: false, reason: 'invite_invalid' });
        expect(setHeader).toHaveBeenCalledWith(
            'set-cookie', expect.stringContaining('or3_invite_token=; Max-Age=0; Path=/'),
        );
        delete event.node.req.headers.cookie;
        expect(await validateInviteRegistration(input)).toEqual({ allowed: true, mode: 'open', invite: null });
    });

    it.each([
        ['explicit form', 'open', 'form'],
        ['explicit header', 'open', 'header'],
        ['invite-only registration', 'invite_only', 'cookie'],
        ['disabled registration', 'disabled', 'cookie'],
    ] as const)('does not fall back or clear the cookie for %s', async (_, mode, source) => {
        const token = createInviteToken(
            { workspaceId: 'team', email: 'test@example.com', exp: Math.floor(Date.now() / 1000) + 3600 },
            'previous-invite-secret',
        );
        const event = makeEvent();
        event.node.req.headers.cookie = `or3_invite_token=${token}`;
        if (source === 'header') event.node.req.headers['x-or3-invite-token'] = token;
        const setHeader = vi.fn();
        event.node.res = { getHeader: vi.fn(), setHeader } as unknown as H3Event['node']['res'];
        expect(await validateInviteRegistration({
            event, store: mockStore as any, mode, email: 'test@example.com',
            ...(source === 'form' ? { inviteToken: token } : {}),
        })).toMatchObject({ allowed: false, reason: mode === 'disabled' ? 'disabled' : 'invite_invalid' });
        expect(setHeader).not.toHaveBeenCalled();
    });

    it('denies disabled mode', async () => {
        const decision = await evaluateUnknownUserRegistration({
            event: makeEvent(),
            store: mockStore as any,
            mode: 'disabled',
        });
        expect(decision).toMatchObject({ allowed: false, reason: 'disabled' });
    });

    it('requires invite for invite_only mode', async () => {
        const decision = await evaluateUnknownUserRegistration({
            event: makeEvent(),
            store: mockStore as any,
            mode: 'invite_only',
        });
        expect(decision).toMatchObject({ allowed: false, reason: 'invite_required' });
    });

    it('accepts valid invite token in invite_only mode', async () => {
        const token = createInviteToken(
            {
                workspaceId: 'ws_1',
                email: 'test@example.com',
                exp: Math.floor(Date.now() / 1000) + 3600,
            },
            'invite-secret'
        );

        const decision = await evaluateUnknownUserRegistration({
            event: makeEvent(),
            store: mockStore as any,
            mode: 'invite_only',
            inviteToken: token,
        });

        expect(decision.allowed).toBe(true);
        if (decision.allowed && decision.invite) {
            expect(decision.invite.payload.workspaceId).toBe('ws_1');
            expect(decision.invite.selectTeamWorkspace).toBe(false);
        }
    });

    it('provisions the configured bootstrap owner without an invite in invite_only mode', async () => {
        const decision = await evaluateUnknownUserRegistration({
            event: makeEvent(),
            store: mockStore as any,
            mode: 'invite_only',
            email: 'Owner@Example.com',
            bootstrapEmail: 'owner@example.com',
        });

        expect(decision).toMatchObject({ allowed: true, mode: 'invite_only', invite: null });
    });

    it('does not exempt non-owner emails in invite_only mode', async () => {
        const decision = await evaluateUnknownUserRegistration({
            event: makeEvent(),
            store: mockStore as any,
            mode: 'invite_only',
            email: 'someone@example.com',
            bootstrapEmail: 'owner@example.com',
        });

        expect(decision).toMatchObject({ allowed: false, reason: 'invite_required' });
    });
});
