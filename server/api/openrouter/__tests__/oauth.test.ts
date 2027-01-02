import { beforeEach, expect, it, vi } from 'vitest';
import { createApp, defineEventHandler, toWebHandler } from 'h3';
const fixture = vi.hoisted(() => ({ userId: 'account-a', saved: vi.fn(), fetch: vi.fn() }));
vi.mock('#imports', () => ({ useRuntimeConfig: () => ({ auth: { enabled: true }, secrets: { provider: 'or3-secrets' }, security: { proxy: {}, allowedOrigins: [] } }) }));
vi.mock('../../../auth/session', () => ({ resolveSessionContext: async () => ({ authenticated: true, provider: 'basic-auth', user: { id: fixture.userId }, workspace: { id: 'workspace' } }) }));
vi.mock('../../../auth/can', () => ({ requireCan: () => {} }));
vi.mock('../../../secrets/openrouter', async importOriginal => ({
    ...await importOriginal<typeof import('../../../secrets/openrouter')>(),
    openRouterCredentialOperation: (...args: unknown[]) => fixture.saved(...args),
}));
import credentials from '../credentials.post';
import handler from '../oauth';
const request = toWebHandler(createApp().use('/api/openrouter/oauth', handler));
beforeEach(() => {
    fixture.userId = 'account-a'; fixture.saved.mockReset().mockResolvedValue({ connected: true, persisted: true });
    fixture.fetch.mockReset().mockResolvedValue(new Response(JSON.stringify({ key: 'sk-or-v1-oauth-secret-canary' })));
    vi.stubGlobal('fetch', fixture.fetch);
});
async function start() {
    const response = await request(new Request('http://localhost/api/openrouter/oauth', { method: 'POST', headers: { host: 'localhost', origin: 'http://localhost', 'content-type': 'application/json', 'x-or3-cloud-intent': 'mutation', 'x-or3-account': JSON.stringify(['basic-auth', fixture.userId]) }, body: '{}' }));
    expect(response.status).toBe(200);
    const url = new URL((await response.json()).url);
    expect(url.origin).toBe('https://openrouter.ai');
    return { state: url.searchParams.get('state')!, cookie: response.headers.get('set-cookie')!.split(';')[0]! };
}
it.each([undefined, JSON.stringify(['basic-auth', 'other-account'])])('refuses OAuth initiation for a missing or stale tab account (%s)', async account => {
    const response = await request(new Request('http://localhost/api/openrouter/oauth', { method: 'POST', headers: {
        host: 'localhost', origin: 'http://localhost', 'content-type': 'application/json', 'x-or3-cloud-intent': 'mutation',
        ...(account ? { 'x-or3-account': account } : {}),
    }, body: '{}' }));
    expect(response.status).toBe(409);
    expect(response.headers.get('set-cookie')).toBeNull();
    expect(fixture.fetch).not.toHaveBeenCalled();
});
it('refuses an OAuth callback origin derived only from a Referer', async () => {
    const response = await request(new Request('http://localhost/api/openrouter/oauth', { method: 'POST', headers: {
        host: 'localhost', referer: 'http://localhost/', 'content-type': 'application/json', 'x-or3-cloud-intent': 'mutation',
        'x-or3-account': JSON.stringify(['basic-auth', fixture.userId]),
    }, body: '{}' }));
    expect(response.status).toBe(400);
    expect(response.headers.get('set-cookie')).toBeNull();
});
it('exchanges and persists on the server, returning only a clean status redirect', async () => {
    const attempt = await start();
    const response = await request(new Request(`http://localhost/api/openrouter/oauth?code=one-use-code&state=${attempt.state}`, { headers: { host: 'localhost', cookie: attempt.cookie } }));
    expect(response.status).toBe(302); expect(response.headers.get('location')).toBe('/openrouter-callback?connection=connected');
    expect(response.headers.get('set-cookie')).toMatch(/^or3-openrouter-local=; Max-Age=0/);
    expect(await response.text()).not.toContain('sk-or-');
    expect(fixture.saved.mock.calls[0]![1]).toEqual({ operation: 'save', key: 'sk-or-v1-oauth-secret-canary' });
    expect(fixture.fetch.mock.calls[0]![0]).toBe('https://openrouter.ai/api/v1/auth/keys');
    expect(fixture.fetch.mock.calls[0]![1].redirect).toBe('error');
});
it.each(['account', 'state', 'cookie'])('refuses an OAuth %s mismatch before exchange', async mismatch => {
    const attempt = await start();
    if (mismatch === 'account') fixture.userId = 'account-b';
    const response = await request(new Request(`http://localhost/api/openrouter/oauth?code=one-use-code&state=${mismatch === 'state' ? 'foreign' : attempt.state}`, { headers: { host: 'localhost', cookie: mismatch === 'cookie' ? '' : attempt.cookie } }));
    expect(response.headers.get('location')).toBe('/openrouter-callback?connection=incomplete');
    expect(response.headers.get('set-cookie')).toBeNull();
    expect(fixture.fetch).not.toHaveBeenCalled(); expect(fixture.saved).not.toHaveBeenCalled();
});
it('does not claim connection success when vault persistence fails', async () => {
    const attempt = await start(); fixture.saved.mockRejectedValue(new Error('private vault detail'));
    const response = await request(new Request(`http://localhost/api/openrouter/oauth?code=one-use-code&state=${attempt.state}`, { headers: { host: 'localhost', cookie: attempt.cookie } }));
    expect(response.headers.get('location')).toBe('/openrouter-callback?connection=failed');
    expect(response.headers.get('set-cookie')).toMatch(/^or3-openrouter-local=; Max-Age=0/);
    expect(await response.text()).not.toContain('private vault detail');
});


const exchange = { operation: 'exchange', code: 'one-use-code', verifier: 'f0'.repeat(64) };
function submit(body: unknown, { remote = true, account = fixture.userId } = {}) {
    const post = toWebHandler(createApp().use(defineEventHandler(event => {
        event.context.remoteWorkspace = remote;
        return credentials(event);
    })));
    return post(new Request('http://localhost/api/openrouter/credentials', { method: 'POST', headers: {
        host: 'localhost', origin: 'http://localhost', 'content-type': 'application/json', 'x-or3-cloud-intent': 'mutation',
        'x-or3-account': JSON.stringify(['basic-auth', account]),
    }, body: JSON.stringify(body) }));
}
it('exchanges the paired browser’s S256 code on its Mac and returns only account metadata', async () => {
    const response = await submit(exchange);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ connected: true, persisted: true });
    expect(JSON.parse(fixture.fetch.mock.calls[0]![1].body)).toEqual({
        code: exchange.code, code_verifier: exchange.verifier, code_challenge_method: 'S256',
    });
    expect(fixture.saved).toHaveBeenCalledWith(expect.objectContaining({ user: { id: fixture.userId } }),
        { operation: 'save', key: 'sk-or-v1-oauth-secret-canary' });
});
it('rejects non-Mac, stale account and malformed remote exchanges before contacting the provider', async () => {
    expect((await submit(exchange, { remote: false })).status).toBe(400);
    expect((await submit(exchange, { account: 'other-account' })).status).toBe(409);
    for (const invalid of [{ verifier: 'short' }, { code: 'a'.repeat(2049) }, { method: 'plain' }]) {
        expect((await submit({ ...exchange, ...invalid })).status).toBe(400);
    }
    expect(fixture.fetch).not.toHaveBeenCalled();
    expect(fixture.saved).not.toHaveBeenCalled();
});
it('never forwards a malformed provider response to the remote browser or vault', async () => {
    fixture.fetch.mockResolvedValueOnce(new Response('sk-or-v1-private-canary'));
    const response = await submit(exchange);
    expect(response.status).toBe(502);
    expect(await response.text()).not.toContain('private-canary');
    expect(fixture.saved).not.toHaveBeenCalled();
});
