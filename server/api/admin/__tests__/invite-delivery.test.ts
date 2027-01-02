import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createHooks } from 'hookable';
import type { NitroRuntimeHooks } from 'nitropack';
import { configureRemoteAdmin } from '../../../admin/remote-registration';
import createSignup from '../signup-invites/create.post';
import createWorkspace from '../workspace/invites/create.post';

// Failure modes: send before storage succeeds, mail a request-controlled link,
// confuse seconds and milliseconds, or turn a mail failure into a failed creation.
const fixture = vi.hoisted(() => ({
    email: 'Recipient@Example.com',
    session: undefined as undefined | { user: { id: string; displayName: string } },
    saveSignup: vi.fn(), saveWorkspace: vi.fn(),
    config: { secrets: { provider: 'fixture', namespace: 'or3' }, auth: { invite: { tokenSecret: 'test-invite-secret' } }, public: { sync: { provider: 'test' } } },
}));
vi.mock('h3', async (original) => ({
    ...await original<typeof import('h3')>(), readBody: () => ({ email: fixture.email }), setResponseHeader: vi.fn(),
}));
vi.mock('../../../admin/signup-invites', () => ({ requireSignupInviteStore: () => ({
    store: { createSignupInvite: fixture.saveSignup, findSignupInviteByTokenHash: vi.fn() },
    context: { principal: { kind: 'super_admin', username: 'admin' } }, config: fixture.config,
}) }));
vi.mock('../../../admin/api', () => ({ requireAdminApiContext: async () => ({ session: fixture.session }) }));
vi.mock('../../../admin/workspace-target', () => ({ resolveAdminWorkspaceTarget: () => 'team' }));
vi.mock('../../../utils/admin/is-admin-enabled', () => ({ requireAdminEnabled: vi.fn() }));
vi.mock('../../../admin/workspace-invites', async (original) => ({
    ...await original<typeof import('../../../admin/workspace-invites')>(),
    requireInviteActor: () => 'owner', requireInviteStore: () => ({ createInvite: fixture.saveWorkspace }),
}));

beforeEach(() => {
    fixture.email = 'Recipient@Example.com';
    fixture.session = undefined;
    vi.stubGlobal('useRuntimeConfig', () => fixture.config);
    vi.stubEnv('OR3_INVITE_PUBLIC_ORIGIN', 'https://chat.example.com');
    vi.stubEnv('OR3_PUBLIC_DOMAIN', '');
});
afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); vi.resetAllMocks(); });

it('uses the Mac’s current address for new invitations while keeping the original binding', async () => {
    vi.stubEnv('OR3_MAC_MANAGED_LOCAL', 'true');
    vi.stubEnv('OR3_STORAGE_FS_ROOT', process.cwd());
    const origin = 'https://m-0123456789ab.or3.net';
    let address = 'https://studio.or3.net';
    try {
        const inviteOrigin = vi.fn(async () => address).mockRejectedValueOnce(new Error('offline'));
        configureRemoteAdmin({ origin, inviteOrigin, sharedSince: 1, mode: 'invite_only' });
        await expect(createSignup({} as never)).rejects.toMatchObject({ statusCode: 503 });
        expect(fixture.saveSignup).not.toHaveBeenCalled();
        for (const target of [address, origin]) {
            address = target;
            const { invite } = await createSignup({} as never);
            expect(invite.inviteUrl).toBe(target + '/#invite=' + invite.token);
        }
    } finally { configureRemoteAdmin(null); }
});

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
        ...(kind === 'workspace' && { workspaceId: 'team', invitedByUserId: 'owner', role: 'viewer' }),
    }]]);
    vi.stubEnv('OR3_INVITE_PUBLIC_ORIGIN', 'javascript:bad');
    await create({} as never);
    expect(listener).toHaveBeenCalledTimes(1);
    vi.stubEnv('OR3_INVITE_PUBLIC_ORIGIN', '');
    vi.stubEnv('OR3_PUBLIC_DOMAIN', 'managed.example.org');
    await create({} as never);
    expect(listener).toHaveBeenLastCalledWith(expect.objectContaining({ inviteUrl: expect.stringMatching(/^https:\/\/managed\.example\.org\/\?invite=/) }));
});

it.each([
    ['signup', 'Brendon', 'owner', false],
    ['workspace', 'Brendon & Jo', 'owner', true],
    ['workspace', 'private@example.org', 'owner', false],
    ['workspace', 'Other owner', 'different', false],
    ['workspace', '', 'owner', false],
] as const)('keeps the saved %s invite usable after Cloudflare rejection (%s)', async (kind, displayName, id, named) => {
    // Each case gets a separate recipient so the real hourly delivery cap remains active.
    fixture.email = `test-${crypto.randomUUID()}@example.com`;
    fixture.session = { user: { id, displayName } };
    const { default: register } = await import('../../../invite-email/sender');
    const installation = await import('../../../invite-email/installation');
    const app = { hooks: createHooks<NitroRuntimeHooks>() };
    vi.stubGlobal('useNitroApp', () => app);
    const fetch = vi.fn(async (_url: string, _opts: RequestInit) => Response.json({ success: false }, { status: 429 }));
    vi.stubGlobal('fetch', fetch);
    const warning = vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(installation, 'currentInstallation').mockResolvedValue({ revision: 1, item: {
        enabled: true, digest: 'fixture', manifest: { kind: 'invite_email', schema: 1, id: 'or3.cloudflare-invites',
            version: '1.0.0', workspace: 'join-workspace', signup: 'create-account', appearance: 'teal' },
        settings: { token: 'synthetic-key', accountId: 'a'.repeat(32), appName: 'OR3 & <Test>', from: 'mail@example.com' },
    } });
    try {
        register(app as never);
        const save = kind === 'signup' ? fixture.saveSignup : fixture.saveWorkspace;
        const create = kind === 'signup' ? createSignup : createWorkspace;
        save.mockRejectedValueOnce(new Error('storage unavailable'));
        await expect(create({} as never)).rejects.toThrow();
        expect(fetch).not.toHaveBeenCalled();
        save.mockResolvedValue({ inviteId: 'saved' });
        const { invite } = await create({} as never);
        expect(fetch).toHaveBeenCalledOnce();
        const body = JSON.parse(String(fetch.mock.calls[0]![1].body));
        expect(body.to).toBe(invite.email);
        if (named) {
            expect(body.html).toContain('Brendon &amp; Jo has invited you');
            expect(body.text).toContain('Brendon & Jo has invited you');
        } else {
            expect(body.html + body.text).not.toContain('has invited you');
            if (displayName) expect(body.html + body.text).not.toContain(displayName);
        }
        expect(body.html).toContain('OR3 &amp; &lt;Test&gt;');
        expect(body.html.match(/src="[^"]+"/g)).toEqual(['src="https://chat.example.com/logos/logo-192.png"']);
        expect(body.html.match(/href="[^"]+"/g)).toEqual(
            Array(2).fill('href="https://chat.example.com' + invite.inviteUrl + '"'),
        );
        expect(body.html.includes('Invite code')).toBe(kind === 'signup');
        expect(body.html).not.toContain('synthetic-key');
        for (const part of [body.html, body.text]) {
            expect(part).toContain('https://chat.example.com' + invite.inviteUrl);
            expect(part).toContain(kind === 'signup' ? 'Invite code' : 'a viewer');
        }
        expect(JSON.stringify(warning.mock.calls)).not.toMatch(/@|invite=|synthetic-key/);
    } finally { vi.restoreAllMocks(); }
});

it('quietly skips default localhost but warns for an explicit invalid origin', async () => {
    const warning = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
        vi.stubEnv('OR3_PUBLIC_DOMAIN', 'localhost');
        vi.stubEnv('OR3_INVITE_PUBLIC_ORIGIN', '');
        fixture.saveSignup.mockResolvedValue({});
        await createSignup({} as never);
        expect(warning).not.toHaveBeenCalled();
        vi.stubEnv('OR3_INVITE_PUBLIC_ORIGIN', 'invalid');
        await createSignup({} as never);
        expect(warning).toHaveBeenCalledOnce();
    } finally { warning.mockRestore(); }
});
