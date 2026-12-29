import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createHooks } from 'hookable';
import type { NitroRuntimeHooks } from 'nitropack';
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

it('uses the enabled mail plugin for private signup codes and preserves custom senders', async () => {
    const { default: register } = await import('../../../invite-email/sender');
    const installation = await import('../../../invite-email/installation');
    const app = { hooks: createHooks<NitroRuntimeHooks>() };
    vi.stubGlobal('useNitroApp', () => app);
    const email = 'verify@example.com';
    const fetch = vi.fn(async (_url: string, _init: RequestInit) =>
        Response.json({ success: true, result: { queued: [email] } }));
    vi.stubGlobal('fetch', fetch);
    const get = vi.spyOn(installation, 'currentInstallation').mockResolvedValue(null);
    const request = { context: {} } as import('h3').H3Event;
    const listener = vi.fn();
    app.hooks.hook('auth.invite:action:created', listener);
    try {
        register(app as never);
        await app.hooks.callHook('request', request);
        expect(get).not.toHaveBeenCalled();
        expect(await request.context.or3SignupMailer()).toBeNull();
        get.mockResolvedValue({ revision: 1, item: {
            enabled: true, digest: 'test', manifest: { kind: 'invite_email', schema: 1,
                id: 'or3.cloudflare-invites', version: '1.0.0', workspace: 'join-workspace',
                signup: 'create-account', appearance: 'teal' },
            settings: { token: 'fixture-key', accountId: 'a'.repeat(32), appName: 'OR3', from: 'mail@example.com' },
        } });
        const send = await request.context.or3SignupMailer();
        const message = { email, code: '01234567', expiresAt: Date.now() + 900000, signal: new AbortController().signal };
        expect(await send(message)).toBe(true);
        const body = JSON.parse(String(fetch.mock.calls[0]![1].body));
        expect(body.to).toBe(email);
        expect(body.text).toContain(message.code);
        expect(body.text).not.toMatch(/invite=|fixture-key/);
        expect(listener).not.toHaveBeenCalled();
        fetch.mockResolvedValueOnce(Response.json({ success: true, result: { queued: [] } }));
        vi.spyOn(console, 'warn').mockImplementation(() => {});
        expect(await send(message)).toBe(false);
        const custom = vi.fn();
        request.context.or3SignupMailer = custom;
        await app.hooks.callHook('request', request);
        expect(request.context.or3SignupMailer).toBe(custom);
    } finally { vi.restoreAllMocks(); }
});
