/** Signing in to the Mac app through the browser, through real h3 requests with the real origin guard. */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createHash, randomBytes } from 'node:crypto';
import { createApp, createRouter, setCookie, toWebHandler } from 'h3';

const fixture = vi.hoisted(() => ({ ssr: true, closed: new Set<string>(), enabled: true }));
const config = {
    security: { proxy: { trustProxy: false }, allowedOrigins: [] }, or3Version: '9.9.9', agentRelayToken: '', auth: { provider: 'test' },
    public: { branding: { appName: 'Family OR3' }, agentRelayUrl: '' },
};
vi.mock('#imports', () => ({ useRuntimeConfig: () => config }));
vi.mock('../../../utils/auth/is-ssr-auth-enabled', () => ({ isSsrAuthEnabled: () => fixture.ssr }));
vi.mock('../../../utils/account-deletion/registry', () => {
    const check = (id: string) => { if (fixture.closed.has(id)) throw Object.assign(new Error('closed'), { statusCode: 403 }); };
    return { assertUserOpen: check, assertAccountOpen: (_p: string, _id: string, userId: string) => check(userId) };
});
vi.mock('../../agents/_request', () => ({ readAgentsSwitch: async () => ({ enabled: fixture.enabled, generation: 0 }) }));
vi.mock('../../../admin/auth/data-paths', () => ({ resolveAdminDataDir: () => '/nonexistent-or3-test' }));
vi.mock('../../../auth/session', () => ({
    resolveSessionContext: async (event: { node: { req: { headers: Record<string, string> } } }) => {
        const user = event.node.req.headers['x-test-user'];
        const provider = event.node.req.headers['x-test-provider'] ?? 'test';
        return user ? { authenticated: true, provider, providerUserId: 'p-' + user, user: { id: user } } : { authenticated: false };
    },
}));
vi.mock('../../../utils/rate-limit/store', async () => {
    const { memoryRateLimitProvider } = await import('../../../utils/rate-limit/providers/memory');
    return { getRateLimitProvider: () => memoryRateLimitProvider };
});

const { registerAuthProvider } = await import('../../../auth/registry');
const { APP_CODE_MS, appSignInCodes, createAppSignInCodes } = await import('../../../../shared/auth/server/app-sign-in');
const started = vi.fn();
let password = '1';
registerAuthProvider({ id: 'test', create: () => ({
    name: 'test', getSession: async () => null,
    startAppSession: async (event, userId) => {
        started(userId);
        if (userId === 'p-gone') return null;
        setCookie(event, 'session', 'for-' + userId, { httpOnly: true });
        return userId === 'p-ticket' ? { ticket: 'one-time' } : {};
    },
    appSessionVersion: async () => password,
}) });
registerAuthProvider({ id: 'old', create: () => ({ name: 'old', getSession: async () => null }) });

const router = createRouter()
    .post('/api/desktop/grant', (await import('../grant.post')).default)
    .post('/api/desktop/session', (await import('../session.post')).default)
    .get('/api/server-info', (await import('../../server-info.get')).default);
const handle = toWebHandler(createApp().use(router));
async function call(method: string, path: string, body?: unknown, headers: Record<string, string> = {}) {
    const response = await handle(new Request(`http://${headers.host ?? 'or3.test'}${path}`, {
        method, ...(body !== undefined && { body: JSON.stringify(body) }),
        headers: {
            host: 'or3.test', origin: 'http://or3.test', 'x-or3-desktop-intent': 'sign-in',
            ...(body !== undefined && { 'content-type': 'application/json' }), ...headers,
        },
    }));
    return { status: response.status, cookie: response.headers.get('set-cookie'), body: await response.json().catch(() => null) as any, cache: response.headers.get('cache-control') };
}
const secret = () => {
    const verifier = randomBytes(32).toString('base64url');
    return { verifier, challenge: createHash('sha256').update(verifier).digest('base64url') };
};
const grant = (user: string, challenge: string, headers = {}) => call('POST', '/api/desktop/grant', { challenge }, { 'x-test-user': user, ...headers });
const redeem = (code: string, verifier: string, headers = {}) => call('POST', '/api/desktop/session', { code, verifier }, headers);

beforeEach(() => {
    vi.useRealTimers();
    Object.assign(fixture, { ssr: true, enabled: true });
    fixture.closed.clear();
    appSignInCodes.clear();
    started.mockClear();
});

describe('signing in to the Mac app', () => {
    it('gives the app its own session, once', async () => {
        const { verifier, challenge } = secret();
        const { status, body: { code }, cache } = await grant('ann', challenge);
        expect([status, cache]).toEqual([200, 'no-store']);
        const first = await redeem(code, verifier);
        expect(first).toMatchObject({ status: 200, body: {} });
        expect(first.cookie).toContain('session=for-p-ann');
        expect((await redeem(code, verifier)).status).toBe(401);
        expect(started).toHaveBeenCalledTimes(1);
    });

    it('passes on a provider’s ticket', async () => {
        const { verifier, challenge } = secret();
        const { body } = await grant('ticket', challenge);
        expect((await redeem(body.code, verifier)).body).toEqual({ ticket: 'one-time' });
    });

    it('refuses a stolen code, and uses it up', async () => {
        const mine = secret();
        const { body: { code } } = await grant('ben', mine.challenge);
        const stolen = await redeem(code, secret().verifier);
        expect(stolen.status).toBe(401);
        expect(stolen.cookie).toBeNull();
        expect((await redeem(code, mine.verifier)).status).toBe(401);
        expect(started).not.toHaveBeenCalled();
    });

    it('refuses a code from another address of the same server, or from before a new password', async () => {
        const { verifier, challenge } = secret();
        const { body } = await grant('dan', challenge);
        expect((await redeem(body.code, verifier, { host: 'other.test', origin: 'http://other.test' })).status).toBe(401);
        const next = secret();
        const { body: { code } } = await grant('dan', next.challenge);
        password = '2';
        expect((await redeem(code, next.verifier)).status).toBe(401);
        expect(started).not.toHaveBeenCalled();
    });

    it('refuses a late, swapped or made-up code with one answer', async () => {
        const codes = createAppSignInCodes();
        const person = { provider: 'test', providerUserId: 'p', userId: 'u', origin: 'http://or3.test' };
        const { verifier, challenge } = secret();
        const late = codes.issue(person, challenge, 1_000)!;
        expect(codes.redeem(late, verifier, 1_000 + APP_CODE_MS)).toBeNull();
        const other = secret();
        const first = codes.issue(person, challenge, 1_000)!;
        const second = codes.issue({ ...person, userId: 'v', providerUserId: 'q' }, other.challenge, 1_000)!;
        expect(codes.redeem(first, other.verifier, 1_001)).toBeNull();
        expect(codes.redeem(second, other.verifier, 1_001)?.userId).toBe('v');
        const answers = [await redeem('x'.repeat(43), verifier), await redeem('short', verifier)];
        expect(new Set(answers.map(a => JSON.stringify([a.status, a.body.statusMessage]))).size).toBe(1);
    });

    it('keeps only the newest three codes of one person and never the code itself', () => {
        const codes = createAppSignInCodes();
        const person = { provider: 'test', providerUserId: 'p', userId: 'u', origin: 'http://or3.test' };
        const all = Array.from({ length: 4 }, () => ({ ...secret() })).map(pair => ({ ...pair, code: codes.issue(person, pair.challenge, 1)! }));
        expect(codes.redeem(all[0]!.code, all[0]!.verifier, 2)).toBeNull();
        expect(codes.redeem(all[3]!.code, all[3]!.verifier, 2)).toEqual(person);
    });

    it('needs this site’s own page, a signed-in person and an open account', async () => {
        const { verifier, challenge } = secret();
        expect((await call('POST', '/api/desktop/grant', { challenge })).status).toBe(401);
        expect((await grant('cat', challenge, { origin: 'https://evil.test' })).status).toBe(403);
        expect((await grant('cat', challenge, { 'x-or3-desktop-intent': 'no' })).status).toBe(403);
        expect((await grant('cat', 'not-a-challenge')).status).toBe(400);
        expect((await grant('cat', challenge, { 'x-test-provider': 'old' })).status).toBe(409);
        const { body: { code } } = await grant('cat', challenge);
        expect((await redeem(code, verifier, { origin: 'https://evil.test' })).status).toBe(403);
        fixture.closed.add('cat');
        expect((await redeem(code, verifier)).status).toBe(403);
        expect(started).not.toHaveBeenCalled();
        const gone = secret();
        const { body } = await grant('gone', gone.challenge);
        expect((await redeem(body.code, gone.verifier)).status).toBe(401);
    });
});

describe('GET /api/server-info', () => {
    it('says what the app needs and nothing about people or set-up', async () => {
        const { status, body, cache } = await call('GET', '/api/server-info');
        expect([status, cache]).toEqual([200, 'no-store']);
        expect(body).toEqual({ or3: true, name: 'Family OR3', version: '9.9.9', accounts: true, appSignIn: true, agentLink: [1], agents: true });
        config.public.agentRelayUrl = 'https://relay.example.com';
        config.auth.provider = 'old';
        expect((await call('GET', '/api/server-info')).body).toMatchObject({ appSignIn: false, relayUrl: 'https://relay.example.com/' });
        // Without Agents there is nothing to link, so the relay isn't named.
        fixture.enabled = false;
        expect((await call('GET', '/api/server-info')).body.relayUrl).toBeUndefined();
        config.public.agentRelayUrl = '';
        config.auth.provider = 'test';
    });
});
