import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createHooks } from 'hookable';
import type { NitroRuntimeHooks } from 'nitropack';
import createSignup from '../signup-invites/create.post';
import createWorkspace from '../workspace/invites/create.post';

// Failure modes: send before storage succeeds, mail a request-controlled link,
// confuse seconds and milliseconds, or turn a mail failure into a failed creation.
const fixture = vi.hoisted(() => ({
    saveSignup: vi.fn(), saveWorkspace: vi.fn(),
    config: { auth: { invite: { tokenSecret: 'test-invite-secret' } }, public: { sync: { provider: 'test' } } },
}));
vi.mock('h3', async (original) => ({
    ...await original<typeof import('h3')>(), readBody: () => ({ email: 'Recipient@Example.com' }), setResponseHeader: vi.fn(),
}));
vi.mock('../../../admin/signup-invites', () => ({ requireSignupInviteStore: () => ({
    store: { createSignupInvite: fixture.saveSignup, findSignupInviteByTokenHash: vi.fn() },
    context: { principal: { kind: 'super_admin', username: 'admin' } }, config: fixture.config,
}) }));
vi.mock('../../../admin/api', () => ({ requireAdminApiContext: vi.fn() }));
vi.mock('../../../admin/workspace-target', () => ({ resolveAdminWorkspaceTarget: () => 'team' }));
vi.mock('../../../utils/admin/is-admin-enabled', () => ({ requireAdminEnabled: vi.fn() }));
vi.mock('../../../admin/workspace-invites', async (original) => ({
    ...await original<typeof import('../../../admin/workspace-invites')>(),
    requireInviteActor: () => 'owner', requireInviteStore: () => ({ createInvite: fixture.saveWorkspace }),
}));

beforeEach(() => {
    vi.stubGlobal('useRuntimeConfig', () => fixture.config);
    vi.stubEnv('OR3_INVITE_PUBLIC_ORIGIN', 'https://chat.example.com');
    vi.stubEnv('OR3_PUBLIC_DOMAIN', '');
});
afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); vi.resetAllMocks(); });

it.each(['signup', 'workspace'] as const)('delivers a redeemable %s link only after persistence', async kind => {
    const hooks = createHooks<NitroRuntimeHooks>();
    vi.stubGlobal('useNitroApp', () => ({ hooks }));
    const save = kind === 'signup' ? fixture.saveSignup : fixture.saveWorkspace;
    const create = kind === 'signup' ? createSignup : createWorkspace;
    const listener = vi.fn(() => { throw new Error('mail unavailable'); });
    hooks.hook('auth.invite:action:created', listener);
    save.mockRejectedValueOnce(new Error('store unavailable'));
    await expect(create({} as never)).rejects.toThrow('store unavailable');
    expect(listener).not.toHaveBeenCalled();
    save.mockResolvedValue({ inviteId: 'saved-id' });
    const { invite } = await create({} as never);
    expect(listener.mock.calls).toEqual([[{
        kind, inviteId: invite.id, email: 'recipient@example.com',
        expiresAt: 'expires_at' in invite ? invite.expires_at : invite.expiresAt * 1000,
        inviteUrl: new URL(invite.inviteUrl, 'https://chat.example.com').href,
        ...(kind === 'workspace' && { workspaceId: 'team', role: 'viewer' }),
    }]]);
    vi.stubEnv('OR3_INVITE_PUBLIC_ORIGIN', 'javascript:bad');
    await create({} as never);
    expect(listener).toHaveBeenCalledTimes(1);
    vi.stubEnv('OR3_INVITE_PUBLIC_ORIGIN', '');
    vi.stubEnv('OR3_PUBLIC_DOMAIN', 'managed.example.org');
    await create({} as never);
    expect(listener).toHaveBeenLastCalledWith(expect.objectContaining({ inviteUrl: expect.stringMatching(/^https:\/\/managed\.example\.org\/\?invite=/) }));
});
