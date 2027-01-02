import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createApp, defineEventHandler, toWebHandler } from 'h3';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import bcrypt from 'bcryptjs';
import { testRuntimeConfig } from '../../../../../tests/setup';
import { writeAdminCredentials } from '../../../../admin/auth/credentials';
import adminGate from '../../../../middleware/admin-gate';
import login from '../login.post';
import logout from '../logout.post';
import changePassword from '../change-password.post';
import restartStatus from '../../system/restart-status.get';
import * as workspaceSession from '../../../../auth/session';
import * as passwordHash from '../../../../admin/auth/hash';
import { clearPasswordChangeRateLimit } from '../../../../admin/auth/rate-limit';

// Transport-level contracts missing from the primitive suites: admission before
// bcrypt, bounded parsing, host gating, same-origin writes, and session revocation after rotation.
describe('admin authentication HTTP security', () => {
    let dir: string;
    let request: ReturnType<typeof toWebHandler>;
    let sequence = 0;
    const password = 'OriginalPassword123';
    beforeEach(async () => {
        dir = await mkdtemp(`${tmpdir()}/or3-auth-security-`);
        vi.stubEnv('OR3_ADMIN_DATA_DIR', dir);
        vi.stubEnv('DISABLE_RATE_LIMIT', '0');
        // Counted per account, so unlike the login budgets a new address does not reset it.
        clearPasswordChangeRateLimit('admin');
        vi.stubGlobal('useRuntimeConfig', () => testRuntimeConfig.value);
        testRuntimeConfig.value.admin = {
            basePath: '/admin', allowedHosts: ['admin.example.test'],
            auth: { username: '', password: '', jwtSecret: 'test-security-secret', jwtExpiry: '24h' },
        };
        testRuntimeConfig.value.security.proxy = { trustProxy: false };
        await writeAdminCredentials({ username: 'admin', password_hash_bcrypt: await bcrypt.hash(password, 4), created_at: '', updated_at: '' });
        const ip = `198.51.100.${++sequence}`;
        const app = createApp().use(defineEventHandler(event => {
            Object.defineProperty(event.node.req, 'socket', { value: { remoteAddress: ip }, configurable: true });
        })).use(adminGate).use('/api/admin/auth/login', login).use('/api/admin/auth/logout', logout).use('/api/admin/auth/change-password', changePassword)
            .use('/api/admin/system/restart-status', restartStatus);
        request = toWebHandler(app);
    });
    afterEach(async () => { vi.restoreAllMocks(); vi.unstubAllEnvs(); vi.unstubAllGlobals(); await rm(dir, { recursive: true, force: true }); });
    const post = (path: string, body: unknown, host = 'admin.example.test', cookie = '') => request(new Request(`http://${host}/api/admin/auth/${path}`, {
        method: 'POST', headers: { 'content-type': 'application/json', host, cookie, origin: `http://${host}`, 'x-or3-admin-intent': 'admin' }, body: JSON.stringify(body),
    }));
    const signIn = async () => (await post('login', { username: 'admin', password })).headers.get('set-cookie')!.split(';')[0]!;

    it('hides login on a host outside the allowlist', async () => {
        expect((await post('login', { username: 'admin', password }, 'public.example.test')).status).toBe(404);
    });
    it('authenticates restart observation without resolving or provisioning workspace state', async () => {
        const signedIn = await post('login', { username: 'admin', password });
        expect(signedIn.status).toBe(200);
        const cookie = signedIn.headers.get('set-cookie')!.split(';')[0]!;
        const resolveSession = vi.spyOn(workspaceSession, 'resolveSessionContext');
        const observe = (cookie: string) => request(new Request('http://admin.example.test/api/admin/system/restart-status', {
            headers: { host: 'admin.example.test', cookie },
        }));
        expect((await observe(cookie)).status).toBe(200);
        expect(resolveSession).not.toHaveBeenCalled();
        expect((await observe('')).status).toBe(401);
        expect(resolveSession).not.toHaveBeenCalled();
    });
    it('requires same-origin admin intent and JSON before login', async () => {
        const verify = vi.spyOn(passwordHash, 'verifyPassword');
        const host = 'admin.example.test';
        const loginWith = (headers: Record<string, string>) => request(new Request('http://' + host + '/api/admin/auth/login', {
            method: 'POST', headers: { host, 'content-type': 'application/json', ...headers },
            body: JSON.stringify({ username: 'admin', password }),
        }));
        const origin = 'http://' + host;
        expect((await loginWith({ origin })).status).toBe(403);
        expect((await loginWith({ origin: 'http://other.example.test', 'x-or3-admin-intent': 'admin' })).status).toBe(403);
        expect((await loginWith({ origin, 'x-or3-admin-intent': 'admin', 'content-type': 'text/plain' })).status).toBe(415);
        expect(verify).not.toHaveBeenCalled();
    });
    it('reads only the host-prefixed session in production and expires it on logout', async () => {
        const local = await signIn();
        expect(local).toMatch(/^or3_admin=/);
        vi.stubEnv('NODE_ENV', 'production');
        const observe = (cookie: string) => request(new Request('http://admin.example.test/api/admin/system/restart-status', {
            headers: { host: 'admin.example.test', cookie },
        }));
        expect((await observe(local)).status).toBe(401);
        const response = await post('login', { username: 'admin', password }, 'admin.example.test', local);
        const cookies = response.headers.getSetCookie();
        const issued = cookies.find(value => value.startsWith('__Host-or3_admin='))!;
        expect(issued).toMatch(/Path=\/(?:;|$).*HttpOnly.*Secure.*SameSite=Strict/);
        expect(issued).not.toContain('Domain=');
        expect(cookies).toContainEqual(expect.stringContaining('or3_admin=; Max-Age=0; Path=/'));
        const cookie = issued.split(';')[0]!;
        expect((await observe(cookie)).status).toBe(200);
        const cleared = await post('logout', {}, 'admin.example.test', cookie);
        expect(cleared.headers.get('set-cookie')).toMatch(/^__Host-or3_admin=; Max-Age=0; Path=\/;.*Secure/);
    });
    it('rejects oversized and malformed login bodies', async () => {
        expect((await post('login', { username: 'admin', password, padding: 'x'.repeat(9000) })).status).toBe(413);
        for (const body of [null, { username: 'admin', password: {} }]) expect((await post('login', body)).status).toBe(400);
    });
    it('requires same-origin admin intent before clearing logout cookies', async () => {
        const logoutRequest = (headers: Record<string, string>) => request(new Request('http://admin.example.test/api/admin/auth/logout', {
            method: 'POST', headers: { host: 'admin.example.test', ...headers },
        }));
        for (const response of [
            await logoutRequest({ origin: 'http://admin.example.test' }),
            await logoutRequest({ origin: 'https://attacker.example', 'x-or3-admin-intent': 'admin' }),
        ]) {
            expect(response.status).toBe(403);
            expect(response.headers.getSetCookie()).toHaveLength(0);
        }
        const response = await logoutRequest({ origin: 'http://admin.example.test', 'x-or3-admin-intent': 'admin' });
        expect(response.status).toBe(200);
        const deletedCookies = response.headers.getSetCookie();
        expect(deletedCookies).toHaveLength(2);
        expect(deletedCookies).toEqual(expect.arrayContaining([
            expect.stringContaining('or3_admin=; Max-Age=0; Path=/'),
            expect.stringContaining('or3_admin=; Max-Age=0; Path=/admin'),
        ]));
    });
    it('admits only five concurrent password guesses', async () => {
        const responses = await Promise.all(Array.from({ length: 8 }, () => post('login', { username: 'admin', password: 'wrong' })));
        expect(responses.filter(r => r.status === 401)).toHaveLength(5);
        expect(responses.filter(r => r.status === 429)).toHaveLength(3);
        const locked = await post('login', { username: 'admin', password: 'wrong' });
        expect(locked.status).toBe(429);
        expect(Number(locked.headers.get('retry-after'))).toBeGreaterThan(0);
    });
    it('bounds password work when usernames rotate', async () => {
        const responses = await Promise.all(Array.from({ length: 22 }, (_, n) => post('login', { username: `unknown-${n}`, password: 'wrong' })));
        expect(responses.filter(r => r.status === 429)).toHaveLength(2);
    }, 20000);
    it('revokes old sessions and renews the rotating session', async () => {
        const signedIn = await post('login', { username: 'admin', password });
        const cookie = signedIn.headers.get('set-cookie')!.split(';')[0]!;
        const rotated = await post('change-password', { currentPassword: password, newPassword: 'ReplacementPassword456' }, 'admin.example.test', cookie);
        expect(rotated.status).toBe(200);
        expect((await post('change-password', { currentPassword: 'ReplacementPassword456', newPassword: 'ThirdPassword789' }, 'admin.example.test', cookie)).status).toBe(401);
        const renewed = rotated.headers.get('set-cookie')!.split(';')[0]!;
        expect((await post('change-password', { currentPassword: 'ReplacementPassword456', newPassword: 'ThirdPassword789' }, 'admin.example.test', renewed)).status).toBe(200);
    });
    it('refuses a password change that is not same-origin admin JSON before checking the password', async () => {
        const cookie = await signIn();
        const verify = vi.spyOn(passwordHash, 'verifyPassword');
        const attempt = async (headers: Record<string, string>) => (await request(new Request('http://admin.example.test/api/admin/auth/change-password', {
            method: 'POST', headers: { host: 'admin.example.test', cookie, ...headers },
            body: JSON.stringify({ currentPassword: password, newPassword: 'ReplacementPassword456' }),
        }))).status;
        const sameOrigin = { origin: 'http://admin.example.test', 'content-type': 'application/json', 'x-or3-admin-intent': 'admin' };
        // What a sibling subdomain can send with the cookie and without a preflight.
        expect(await attempt({ origin: 'http://sibling.example.test', 'content-type': 'text/plain' })).toBe(403);
        expect(await attempt({ ...sameOrigin, origin: 'http://sibling.example.test' })).toBe(403);
        expect(await attempt({ origin: sameOrigin.origin, 'content-type': sameOrigin['content-type'] })).toBe(403);
        expect(await attempt({ ...sameOrigin, 'content-type': 'text/plain' })).toBe(415);
        expect(verify).not.toHaveBeenCalled();
    });
    it('admits only five wrong current passwords per account', async () => {
        let cookie = await signIn();
        const change = (currentPassword: string) => post('change-password', { currentPassword, newPassword: 'ReplacementPassword456' }, 'admin.example.test', cookie);
        for (let n = 0; n < 4; n++) expect((await change('wrong')).status).toBe(401);
        const rotated = await change(password);
        expect(rotated.status).toBe(200);
        // A correct password starts a fresh budget.
        cookie = rotated.headers.get('set-cookie')!.split(';')[0]!;
        const responses = await Promise.all(Array.from({ length: 8 }, () => change('wrong')));
        expect(responses.filter(r => r.status === 401)).toHaveLength(5);
        expect(responses.filter(r => r.status === 429)).toHaveLength(3);
        const locked = await change('ReplacementPassword456');
        expect(locked.status).toBe(429);
        expect(Number(locked.headers.get('retry-after'))).toBeGreaterThan(0);
    });
    it('rejects new passwords over bcrypt’s UTF-8 byte limit', async () => {
        const signedIn = await post('login', { username: 'admin', password });
        for (const newPassword of ['Aa1'.padEnd(73, 'a'), `Aa1${'é'.repeat(36)}`]) {
            expect((await post('change-password', { currentPassword: password, newPassword }, 'admin.example.test', signedIn.headers.get('set-cookie')!.split(';')[0]!)).status).toBe(400);
        }
    });
});
