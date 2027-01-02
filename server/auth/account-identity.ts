import { createHash } from 'node:crypto';
import { lstatSync, realpathSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { compare } from 'bcryptjs';
import { createError, type H3Event } from 'h3';
import { useRuntimeConfig } from '#imports';
import { requireAccountIdentityAdapter } from './account-identity-adapter';
import { verifiedAccountSession } from './session';
import { assertAccountOpen } from '../utils/account-deletion/registry';

interface Subject {
    providerId: string;
    providerUserId: string;
    userId: string;
}

function unavailable(): never {
    throw createError({ statusCode: 503, statusMessage: 'Account identity verification unavailable' });
}

function reauthenticate(): never {
    throw createError({ statusCode: 403, statusMessage: 'Verify your identity again', data: { code: 'REAUTH_REQUIRED' } });
}

function basicFile() {
    const path = process.env.OR3_BASIC_AUTH_DB_PATH || '.data/or3-basic-auth.sqlite';
    if (path === ':memory:') unavailable();
    try {
        const file = resolve(path);
        const stat = lstatSync(file, { bigint: true });
        if (!stat.isFile() || stat.nlink !== 1n) unavailable();
        return { file: realpathSync(file), dev: stat.dev.toString(), ino: stat.ino.toString() };
    } catch { unavailable(); }
}

function clerkSecret() {
    const secret = process.env.NUXT_CLERK_SECRET_KEY;
    if (process.env.OR3_ACCOUNT_DELETION_DEDICATED_CLERK !== 'true' || !secret?.trim()) unavailable();
    return secret;
}

/** Persist only a one-way binding. A different DB or Clerk deployment must
 * never turn a missing identity in the wrong store into a successful retry. */
export function accountIdentityBinding(providerId: string): string {
    const config: Partial<ReturnType<typeof useRuntimeConfig>> = useRuntimeConfig();
    if (!config.auth?.enabled || config.auth.provider !== providerId) unavailable();
    const scope = providerId === 'basic-auth' ? basicFile()
        : providerId === 'clerk' ? clerkSecret()
        : requireAccountIdentityAdapter(providerId).binding();
    if (!scope) unavailable();
    return createHash('sha256').update(JSON.stringify(['or3-identity-v1', providerId, scope])).digest('hex');
}

export function assertAccountIdentitySupported(providerId: string): void {
    accountIdentityBinding(providerId);
}

function openBasic(readOnly: boolean) {
    try {
        const url = pathToFileURL(basicFile().file);
        url.search = readOnly ? 'mode=ro' : 'mode=rw';
        const { DatabaseSync } = process.getBuiltinModule('node:sqlite');
        const db = new DatabaseSync(url.href, { readOnly, defensive: true, allowExtension: false });
        try {
            db.exec('PRAGMA trusted_schema=OFF; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=2000');
            if (!readOnly) db.exec('PRAGMA synchronous=FULL; PRAGMA secure_delete=ON');
            return db;
        } catch (error) { db.close(); throw error; }
    } catch { unavailable(); }
}

function assertNotBootstrap(email: unknown) {
    if (typeof email !== 'string' || !email) unavailable();
    if (process.env.OR3_BASIC_AUTH_BOOTSTRAP_PASSWORD &&
        email.trim().toLowerCase() === process.env.OR3_BASIC_AUTH_BOOTSTRAP_EMAIL?.trim().toLowerCase()) {
        throw createError({ statusCode: 409, statusMessage: 'Remove the bootstrap login setting before closing this account',
            data: { code: 'BOOTSTRAP_ACCOUNT' } });
    }
}

function basicProof(id: string, sid: string, version: number): string {
    const db = openBasic(true);
    try {
        const account = db.prepare(`SELECT a.email, a.password_hash FROM basic_auth_accounts a
            JOIN basic_auth_sessions s ON s.account_id=a.id
            WHERE a.id=? AND s.id=? AND s.revoked_at IS NULL AND s.expires_at>? AND a.token_version=?`)
            .get(id, sid, Date.now(), version);
        if (!account || typeof account.password_hash !== 'string') reauthenticate();
        assertNotBootstrap(account.email);
        return account.password_hash;
    } finally { db.close(); }
}

function eraseBasic(id: string) {
    const db = openBasic(false);
    try {
        db.exec('BEGIN IMMEDIATE');
        const row = db.prepare('SELECT email FROM basic_auth_accounts WHERE id=?').get(id);
        if (row) assertNotBootstrap(row.email);
        db.prepare('DELETE FROM basic_auth_sessions WHERE account_id=?').run(id);
        db.prepare('DELETE FROM basic_auth_accounts WHERE id=?').run(id);
        if (db.prepare('SELECT 1 FROM basic_auth_sessions WHERE account_id=?').get(id) ||
            db.prepare('SELECT 1 FROM basic_auth_accounts WHERE id=?').get(id)) unavailable();
        db.exec('COMMIT');
    } catch {
        if (db.isTransaction) db.exec('ROLLBACK');
        unavailable();
    } finally { db.close(); }
}

// Keep provider error bodies, credentials and URLs out of receipts and logs.
// The host can also run with Clerk SDK packages omitted (Basic Auth profile).
async function clerk(kind: 'sessions' | 'users', id: string, method: 'GET' | 'DELETE' = 'GET') {
    if (!(kind === 'users' ? /^user_[A-Za-z0-9]+$/ : /^sess_[A-Za-z0-9]+$/).test(id)) unavailable();
    try {
        const response = await fetch(`https://api.clerk.com/v1/${kind}/${id}`, {
            method, redirect: 'error', signal: AbortSignal.timeout(10_000),
            headers: { Authorization: 'Bearer ' + clerkSecret() },
        });
        const body = await response.json() as (Record<string, unknown> & { errors?: { code?: unknown }[] }) | null;
        if (response.status === 404 && Array.isArray(body?.errors) && body.errors.length === 1 &&
            body.errors[0]?.code === 'resource_not_found') return null;
        if (!response.ok || body?.id !== id) unavailable();
        return body;
    } catch { unavailable(); }
}

function verifyFactorAge(claims: Record<string, unknown>, mfa: boolean) {
    // fva is a signed age in whole minutes. iat only adjusts that age for
    // elapsed time. A freshly refreshed token by itself proves nothing.
    const { iat, fva } = claims;
    const now = Date.now() / 1000;
    if (typeof iat !== 'number' || !Number.isSafeInteger(iat) || iat > now + 5 ||
        !Array.isArray(fva) || fva.length !== 2) reauthenticate();
    const fresh = (age: unknown) => typeof age === 'number' && Number.isSafeInteger(age)
        && age >= 0 && age * 60 + Math.max(0, now - iat) < 300;
    if (!fresh(fva[0]) || ((mfa || fva[1] !== -1) && !fresh(fva[1]))) reauthenticate();
}

export async function verifyAccountDeletion(event: H3Event, subject: Subject, reauth?: string) {
    const { providerId, providerUserId, userId } = subject;
    const binding = accountIdentityBinding(providerId);
    const session = verifiedAccountSession(event);
    const claims = session?.claims;
    if (!session || !userId || !providerUserId || session.provider !== providerId ||
        session.user.id !== providerUserId || !claims || claims.sub !== providerUserId ||
        typeof claims.sid !== 'string' || !claims.sid || !(session.expiresAt.getTime() > Date.now())) reauthenticate();
    assertAccountOpen(providerId, providerUserId, userId);
    if (providerId === 'basic-auth') {
        if (!reauth || reauth.length > 512 || typeof claims.ver !== 'number' || !Number.isSafeInteger(claims.ver)) reauthenticate();
        const hash = basicProof(providerUserId, claims.sid, claims.ver);
        if (!await compare(reauth, hash) || hash !== basicProof(providerUserId, claims.sid, claims.ver)) reauthenticate();
    } else if (providerId !== 'clerk') {
        if (!reauth || reauth.length > 512 || !await requireAccountIdentityAdapter(providerId).verify(session, reauth)) {
            reauthenticate();
        }
    } else {
        if (claims.act || claims.sts === 'pending' || reauth !== undefined) reauthenticate();
        verifyFactorAge(claims, false);
        const active = await clerk('sessions', claims.sid);
        if (active?.user_id !== providerUserId || active.status !== 'active' || active.actor) reauthenticate();
        const user = await clerk('users', providerUserId);
        if (!user || user.banned || user.locked || typeof user.two_factor_enabled !== 'boolean') reauthenticate();
        verifyFactorAge(claims, user.two_factor_enabled);
    }
    if (session.expiresAt.getTime() <= Date.now() || binding !== accountIdentityBinding(providerId)) reauthenticate();
    assertAccountOpen(providerId, providerUserId, userId);
}

/** Worker only. Input comes from a durably accepted account request. */
export async function eraseAccountIdentity(subject: Subject & { identityBinding: string }) {
    const { providerId, providerUserId, identityBinding } = subject;
    if (!subject.userId || !providerUserId || accountIdentityBinding(providerId) !== identityBinding) unavailable();
    if (providerId === 'basic-auth') return eraseBasic(providerUserId);
    if (providerId !== 'clerk') {
        await requireAccountIdentityAdapter(providerId).erase(providerUserId);
        if (accountIdentityBinding(providerId) !== identityBinding) unavailable();
        return;
    }
    const before = await clerk('users', providerUserId);
    if (!before) return;
    if (accountIdentityBinding(providerId) !== identityBinding) unavailable();
    const result = await clerk('users', providerUserId, 'DELETE');
    if (result && result.deleted !== true) unavailable();
    if (await clerk('users', providerUserId) || accountIdentityBinding(providerId) !== identityBinding) unavailable();
}
