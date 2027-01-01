import type { H3Event } from 'h3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { hashSync } from 'bcryptjs';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { testRuntimeConfig } from '../../../tests/setup';
import { registerAccountIdentityAdapter } from '../account-identity-adapter';
import { accountIdentityBinding, eraseAccountIdentity, verifyAccountDeletion } from '../account-identity';

const evidence = vi.hoisted(() => vi.fn());
vi.mock('../session', () => ({ verifiedAccountSession: evidence }));
const event = {} as H3Event;
const basic = { userId: 'local-one', providerId: 'basic-auth', providerUserId: 'one' };
const clerk = { userId: 'local-two', providerId: 'clerk', providerUserId: 'user_Test' };
const now = () => Math.floor(Date.now() / 1000);
const backend = vi.fn();
function provider(value: typeof basic, claims: Record<string, unknown>) {
    testRuntimeConfig.value = {
        ...testRuntimeConfig.value,
        auth: { ...testRuntimeConfig.value.auth, enabled: true, provider: value.providerId },
    };
    evidence.mockReturnValue({
        provider: value.providerId,
        user: { id: value.providerUserId },
        expiresAt: new Date(Date.now() + 60_000),
        claims: { sub: value.providerUserId, sid: 'sess_Test', ...claims },
    });
}
function json(data: unknown, status = 200) {
    return new Response(JSON.stringify(data), { status });
}

beforeEach(() => {
    vi.stubGlobal('fetch', backend.mockReset());
    vi.stubEnv('OR3_ACCOUNT_DELETION_DEDICATED_CLERK', 'true');
    vi.stubEnv('NUXT_CLERK_SECRET_KEY', 'fake-instance-key');
    vi.stubEnv('OR3_BASIC_AUTH_BOOTSTRAP_PASSWORD', '');
});
afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
});
describe('Basic Auth account closure', () => {
    let root: string;
    let db: DatabaseSync;
    beforeEach(() => {
        root = mkdtempSync(join(tmpdir(), 'or3-auth-check-'));
        const path = join(root, 'identity.sqlite');
        vi.stubEnv('OR3_BASIC_AUTH_DB_PATH', path);
        db = new DatabaseSync(path);
        db.exec(`CREATE TABLE basic_auth_accounts(id TEXT PRIMARY KEY, email TEXT, password_hash TEXT, token_version INTEGER);
            CREATE TABLE basic_auth_sessions(id TEXT PRIMARY KEY, account_id TEXT REFERENCES basic_auth_accounts(id), revoked_at INTEGER, expires_at INTEGER);
        `);
        for (const id of ['one', 'other']) {
            db.prepare('INSERT INTO basic_auth_accounts VALUES(?,?,?,?)').run(id, id + '@test.invalid', hashSync('password', 4), 3);
            db.prepare('INSERT INTO basic_auth_sessions VALUES(?,?,NULL,?)').run(id === 'one' ? 'sess_Test' : 'sess_other', id, Date.now() + 90_000);
        }
        db.prepare('INSERT INTO basic_auth_sessions VALUES(?,?,NULL,?)').run('rotated', 'one', Date.now() + 90_000);
        provider(basic, { ver: 3 });
    });
    afterEach(() => { db.close(); rmSync(root, { recursive: true, force: true }); });

    it('requires current password and still-live session, refusing password changes during comparison', async () => {
        await expect(verifyAccountDeletion(event, basic, 'wrong')).rejects.toMatchObject({ statusCode: 403 });
        await expect(verifyAccountDeletion(event, basic)).rejects.toMatchObject({ statusCode: 403 });
        await verifyAccountDeletion(event, basic, 'password');
        const inFlight = verifyAccountDeletion(event, basic, 'password');
        db.prepare('UPDATE basic_auth_accounts SET token_version=4 WHERE id=?').run('one');
        await expect(inFlight).rejects.toMatchObject({ statusCode: 403 });
        provider(basic, { ver: 4, sid: 'sess_other' });
        await expect(verifyAccountDeletion(event, basic, 'password')).rejects.toMatchObject({ statusCode: 403 });
        provider(basic, { ver: 4 });
        db.exec('UPDATE basic_auth_sessions SET revoked_at=1');
        await expect(verifyAccountDeletion(event, basic, 'password')).rejects.toMatchObject({ statusCode: 403 });
        expect(backend).not.toHaveBeenCalled();
    });

    it('preserves other accounts and cannot reinterpret a missing or changed auth store as erasure', async () => {
        const job = { ...basic, identityBinding: accountIdentityBinding('basic-auth') };
        await expect(eraseAccountIdentity({ ...job, identityBinding: 'wrong' })).rejects.toMatchObject({ statusCode: 503 });
        expect(db.prepare('SELECT COUNT(*) n FROM basic_auth_accounts').get()?.n).toBe(2);
        await eraseAccountIdentity(job);
        await eraseAccountIdentity(job);
        expect(db.prepare('SELECT id FROM basic_auth_accounts').all()).toEqual([{ id: 'other' }]);
        expect(db.prepare('SELECT id FROM basic_auth_sessions').all()).toEqual([{ id: 'sess_other' }]);
        vi.stubEnv('OR3_BASIC_AUTH_DB_PATH', join(root, 'missing.sqlite'));
        await expect(eraseAccountIdentity(job)).rejects.toMatchObject({ statusCode: 503 });
    });

    it('refuses an operator bootstrap identity which would be recreated after restart', async () => {
        vi.stubEnv('OR3_BASIC_AUTH_BOOTSTRAP_PASSWORD', 'value');
        vi.stubEnv('OR3_BASIC_AUTH_BOOTSTRAP_EMAIL', 'ONE@test.invalid');
        await expect(verifyAccountDeletion(event, basic, 'password')).rejects.toMatchObject({ data: { code: 'BOOTSTRAP_ACCOUNT' } });
    });
});

describe('dedicated Clerk instance', () => {
    const active = () => json({ id: 'sess_Test', user_id: clerk.providerUserId, status: 'active' });
    const user = () => json({ id: clerk.providerUserId, two_factor_enabled: true });
    const absent = () => json({ errors: [{ code: 'resource_not_found' }] }, 404);
    beforeEach(() => { provider(clerk, { iat: now(), fva: [0, 1] }); });

    it('requires recent signed factors and a live session with the same subject', async () => {
        backend.mockResolvedValueOnce(active()).mockResolvedValueOnce(user());
        await verifyAccountDeletion(event, clerk);
        expect(backend).toHaveBeenCalledWith('https://api.clerk.com/v1/sessions/sess_Test', expect.objectContaining({ method: 'GET', redirect: 'error' }));
        provider(clerk, { iat: now(), fva: [0, -1] });
        backend.mockResolvedValueOnce(active()).mockResolvedValueOnce(user());
        await expect(verifyAccountDeletion(event, clerk)).rejects.toMatchObject({ statusCode: 403 });
        backend.mockResolvedValueOnce(json({ id: 'sess_Test', user_id: 'user_other', status: 'active' }));
        await expect(verifyAccountDeletion(event, clerk)).rejects.toMatchObject({ statusCode: 403 });
        expect(backend).toHaveBeenCalledTimes(5);
    });

    it.each([{ fva: [5, -1] }, { fva: [-1, 0] }, { fva: ['0', 0] }, { fva: [0, 0], act: {} },
        { fva: [0, 0], iat: -1 }, { fva: [0, 0], sub: 'user_other' }, { fva: undefined }])(
        'does not grant closure from a refreshed or impersonated session %o', async claims => {
            provider(clerk, { iat: now(), ...claims });
            await expect(verifyAccountDeletion(event, clerk)).rejects.toMatchObject({ statusCode: 403 });
            expect(backend).not.toHaveBeenCalled();
        });

    it('requires the original dedicated tenant and positive confirmation of absence across retries', async () => {
        const job = { ...clerk, identityBinding: accountIdentityBinding('clerk') };
        vi.stubEnv('OR3_ACCOUNT_DELETION_DEDICATED_CLERK', 'false');
        await expect(eraseAccountIdentity(job)).rejects.toMatchObject({ statusCode: 503 });
        vi.stubEnv('OR3_ACCOUNT_DELETION_DEDICATED_CLERK', 'true');
        vi.stubEnv('NUXT_CLERK_SECRET_KEY', 'a-different-key');
        await expect(eraseAccountIdentity(job)).rejects.toMatchObject({ statusCode: 503 });
        vi.stubEnv('NUXT_CLERK_SECRET_KEY', 'fake-instance-key');
        expect(backend).not.toHaveBeenCalled();
        backend.mockResolvedValueOnce(json({}, 404));
        await expect(eraseAccountIdentity(job)).rejects.toMatchObject({ statusCode: 503 });
        backend.mockResolvedValueOnce(user()).mockResolvedValueOnce(json({ id: 'user_Test', deleted: true })).mockResolvedValueOnce(user());
        await expect(eraseAccountIdentity(job)).rejects.toMatchObject({ statusCode: 503 });
        backend.mockResolvedValueOnce(user()).mockResolvedValueOnce(json({ id: 'user_Test', deleted: true })).mockResolvedValueOnce(absent());
        await eraseAccountIdentity(job);
        backend.mockResolvedValueOnce(absent());
        await eraseAccountIdentity(job);
        for (const [url] of backend.mock.calls) expect(url).toBe('https://api.clerk.com/v1/users/user_Test');
        expect(backend.mock.calls.filter(([, init]) => init.method === 'DELETE')).toHaveLength(2);
    });
});

it('binds an installed password provider to the verified subject and the original deployment', async () => {
    const subject = { ...basic, providerId: 'supabase' };
    provider(subject, {});
    expect(() => accountIdentityBinding(subject.providerId)).toThrow();
    const verify = vi.fn().mockResolvedValue(false);
    const erase = vi.fn();
    const binding = vi.fn().mockReturnValue('project-one');
    const dispose = registerAccountIdentityAdapter(subject.providerId, { verify, erase, binding });
    try {
        const job = { ...subject, identityBinding: accountIdentityBinding(subject.providerId) };
        await expect(verifyAccountDeletion(event, subject)).rejects.toMatchObject({ statusCode: 403 });
        expect(verify).not.toHaveBeenCalled();
        await expect(verifyAccountDeletion(event, subject, 'wrong')).rejects.toMatchObject({ statusCode: 403 });
        verify.mockResolvedValue(true);
        await verifyAccountDeletion(event, subject, 'current');
        expect(verify).toHaveBeenLastCalledWith(expect.objectContaining({ user: { id: subject.providerUserId } }), 'current');
        binding.mockReturnValue('project-two');
        await expect(eraseAccountIdentity(job)).rejects.toMatchObject({ statusCode: 503 });
        expect(erase).not.toHaveBeenCalled();
        binding.mockReturnValue('project-one');
        await eraseAccountIdentity(job);
        expect(erase).toHaveBeenCalledExactlyOnceWith(subject.providerUserId);
    } finally { dispose(); }
});
