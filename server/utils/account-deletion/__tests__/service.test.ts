import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { H3Event } from 'h3';
import { destroySqliteDb, getRawDb, initializeSqliteDb } from '~~/node_modules/or3-provider-sqlite/dist/runtime/server/db/kysely.js';
import { runMigrations } from '~~/node_modules/or3-provider-sqlite/dist/runtime/server/db/migrate.js';
import { initializeVersionedJournal, openVersionedJournal } from '../../storage/versioned-journal';
import { requireUnenrolledStorage, versionedStorageScopeId } from '../../storage/versioned-runtime-config';
import { durableWebhookStore } from '../webhooks';
import { createDeletionService, installDeletionSchema } from '../service';
import { runDeletionTurn, type WorkerContext } from '../../../../packages/versioned-storage/runtime/server/account-deletion-worker';
import { assertAccountOpen, assertUserOpen, registerDeletionService, requireDeletionService } from '../registry';

const mock = vi.hoisted(() => ({
    auth: vi.fn(), erase: vi.fn(), billing: vi.fn(), secrets: vi.fn(), legacy: vi.fn(), generations: vi.fn(),
    binding: vi.fn(() => 'billing'),
}));
vi.mock('../../../auth/account-identity', () => ({
    accountIdentityBinding: () => 'identity', assertAccountIdentitySupported: vi.fn(),
    verifyAccountDeletion: mock.auth, eraseAccountIdentity: mock.erase,
}));
vi.mock('../billing', () => ({
    requireBillingClosureReady: vi.fn(), accountBillingBinding: mock.binding, closeAccountBilling: mock.billing,
}));
vi.mock('../secrets', () => ({ requireVaultClosureReady: vi.fn(), eraseAccountSecrets: mock.secrets }));
vi.mock('../sqlite-connect', () => ({ revokeClosureConnections: async () => true }));
vi.mock('../../../../packages/versioned-storage/runtime/server/account-legacy', () => ({
    eraseLegacyWorkspaceBatch: mock.legacy, eraseAccountTemplateBatch: vi.fn(),
}));
vi.mock('../../storage/account-generations', () => ({ eraseAccountGenerationBatch: mock.generations }));

const subject = { userId: 'u', providerId: 'clerk', providerUserId: 'fixture-external-1' };
const event = {} as H3Event;
let db: ReturnType<typeof getRawDb>, dir: string, journal: ReturnType<typeof openVersionedJournal>;
let ctx: WorkerContext;
let service: ReturnType<typeof createDeletionService>;
let clock = 0;
const wake = vi.fn();
let binding: { path: string; namespaceId: string; scopeId: string };
const endpoint = 'https://fixture.invalid';
const bucket = 'synthetic';
function open(accepting = true) {
    journal = openVersionedJournal({ ...binding, database: db, cleanupEnabled: true });
    installDeletionSchema(db);
    journal.accounts.install();
    ctx = { journal: journal.accounts, accepting, providerId: 'clerk', keyPrefix: '', bucket,
        billingEnabled: true, vaultBinding: 'vault', getDb: getRawDb, client: {} as never, deps: {} as never };
    service = createDeletionService(ctx, wake);
}
function confirm(confirmation: string) {
    return service.confirm(event, subject, { confirmation, phrase: 'DELETE MY ACCOUNT' });
}
function snapshot(name: string) {
    const path = join(dir, 'db', name);
    db.prepare('VACUUM INTO ?').run(path);
    return () => spawnSync(process.execPath, [
        '--import','tsx','scripts/storage/init-generation-journal.ts','--verify','--database',path,
        '--namespace',binding.namespaceId,'--endpoint',endpoint,'--bucket',bucket,'--journal',binding.path,
    ], { encoding: 'utf8' }).status;
}
function status() { return db.prepare('SELECT * FROM account_deletions').get(); }

beforeEach(async () => {
    vi.clearAllMocks();
    mock.auth.mockReset();
    mock.binding.mockReturnValue('billing');
    mock.legacy.mockResolvedValue({ state: 'complete', removed: 0 });
    mock.generations.mockResolvedValue({ state: 'complete' });
    dir = mkdtempSync(join(tmpdir(), 'or3-closure-service-'));
    for (const folder of ['db','journal']) mkdirSync(join(dir, folder), { mode: 0o700 });
    binding = { path: join(dir, 'journal', 'receipt.sqlite'), namespaceId: randomUUID(),
        scopeId: versionedStorageScopeId({ endpoint, bucket, keyPrefix: '' }) };
    await runMigrations(await initializeSqliteDb({ path: join(dir,'db','main.sqlite'), driver:'better-sqlite3',
        journalMode:'WAL', synchronous:'FULL' }));
    db = getRawDb();
    db.exec(`INSERT INTO users(id,email) VALUES ('u','a@example.test'),('other','b@example.test');
        INSERT INTO auth_accounts(id,user_id,provider,provider_user_id) VALUES ('a','u','clerk','fixture-external-1');
        INSERT INTO workspaces(id,name,owner_user_id) VALUES ('mine','Mine','u'),('shared','Shared','u'),('theirs','Theirs','other');
        INSERT INTO workspace_members(id,workspace_id,user_id,role) VALUES ('1','mine','u','owner'),
            ('2','shared','u','owner'),('3','shared','other','owner'),('4','theirs','u','editor'),('5','theirs','other','owner');
        INSERT INTO s_posts(id,workspace_id,data_json) VALUES ('p','mine','{}'), ('p','shared','{}'), ('p','theirs','{}');`);
    initializeVersionedJournal({ ...binding, database: db });
    open();
    clock = Date.now();
    vi.spyOn(Date, 'now').mockImplementation(() => clock);
});
afterEach(async () => {
    vi.restoreAllMocks();
    journal?.close();
    await destroySqliteDb();
    rmSync(dir, { recursive: true, force: true });
});

describe('confirmed account deletion', () => {
    it('binds private scope, identity, one-time challenge, reauthentication, billing and expiry', async () => {
        const initial = service.preview(subject);
        expect(initial).toMatchObject({ personalCount: 1, sharedCount: 0, membershipCount: 2, billingEnabled: true });
        const input = { confirmation: initial.confirmation, phrase: 'DELETE MY ACCOUNT' as const };
        await expect(service.confirm(event, { ...subject, userId: 'other' }, input)).rejects.toMatchObject({ statusCode: 409 });
        expect(mock.auth).not.toHaveBeenCalled();
        mock.auth.mockRejectedValueOnce(new Error('wrong credentials'));
        await expect(confirm(initial.confirmation)).rejects.toThrow('wrong credentials');
        await expect(confirm(initial.confirmation)).rejects.toMatchObject({ statusCode: 409 });
        const stale = service.preview(subject);
        clock += 300_001;
        await expect(confirm(stale.confirmation)).rejects.toMatchObject({ statusCode: 409 });
        const drift = service.preview(subject);
        mock.binding.mockReturnValue('different');
        await expect(confirm(drift.confirmation)).rejects.toMatchObject({ statusCode: 409 });
        const current = service.preview(subject);
        mock.auth.mockImplementationOnce(() => db.exec("INSERT INTO workspace_members VALUES ('6','mine','other','editor',0)"));
        await expect(confirm(current.confirmation)).rejects.toMatchObject({ statusCode: 409 });
        expect(status()).toBeUndefined();
        expect(wake).not.toHaveBeenCalled();
        expect(db.prepare('SELECT count(*) n FROM s_posts').get()).toEqual({ n: 3 });
    });
    it('invalidates an in-flight confirmation when another preview supersedes it', async () => {
        const initial = service.preview(subject);
        mock.auth.mockImplementationOnce(() => { service.preview(subject); });
        await expect(confirm(initial.confirmation)).rejects.toMatchObject({ statusCode: 409 });
        expect(service.isClosed(subject.userId)).toBe(false);
    });

    it('keeps another user’s refreshed confirmation valid past its first rate-limit window', async () => {
        db.exec("INSERT INTO auth_accounts(id,user_id,provider,provider_user_id) VALUES ('b','other','clerk','other-ext')");
        db.exec("UPDATE workspace_members SET role='owner' WHERE id='4'");
        service.preview(subject);
        clock += 240_000;
        const updated = service.preview(subject);
        clock += 61_000;
        service.preview({ userId: 'other', providerId: 'clerk', providerUserId: 'other-ext' });
        await expect(confirm(updated.confirmation)).resolves.toMatchObject({ status: 'accepted' });
    });

    it('limits verification attempts across fresh challenges, and rolls back on journal failure', async () => {
        mock.auth.mockRejectedValue(new Error('denied'));
        for (let i = 0; i < 5; i++) await expect(confirm(service.preview(subject).confirmation)).rejects.toThrow('denied');
        expect(() => service.preview(subject)).toThrow(/Too many/);
        clock += 300_001;
        mock.auth.mockResolvedValue(undefined);
        vi.spyOn(ctx.journal, 'prepare').mockImplementationOnce(() => { throw new Error('journal unavailable'); });
        await expect(confirm(service.preview(subject).confirmation)).rejects.toThrow('journal unavailable');
        expect(status()).toBeUndefined();
        expect(db.prepare('SELECT count(*) n FROM auth_accounts').get()).toEqual({ n: 1 });
        expect(db.prepare('SELECT count(*) n FROM closed_users').get()).toEqual({ n: 0 });
    });
    it('removes user webhooks across all spaces atomically, fencing stale deliveries and registrations', async () => {
        const store = durableWebhookStore(db);
        const input = {
            scope: 'user' as const, user_id: 'u', workspace_id: 'shared',
            url: 'https://receiver.invalid/path', label: 'test', events: ['thread.created'],
            custom_hooks: ['fixture'], signing_secret_enc: 'private', enabled: true,
        };
        const mine = await store.createWebhook(input);
        const detached = await store.createWebhook({ ...input, workspace_id: 'former' });
        const admin = await store.createWebhook({ ...input, scope: 'admin' });
        const other = await store.createWebhook({ ...input, user_id: 'other' });
        for (const hook of [mine, detached, admin, other]) {
            db.prepare(`INSERT INTO webhook_delivery_logs(id,webhook_id,event_id,event_type,
                attempt,status,request_payload,created_at) VALUES(?,?,'e','thread.created',1,?,'secret',0)`)
                .run(hook.id, hook.id, hook === mine ? 'in_flight' : 'pending');
        }
        vi.spyOn(ctx.journal, 'prepare').mockImplementationOnce(() => { throw new Error('journal unavailable'); });
        await expect(confirm(service.preview(subject).confirmation)).rejects.toThrow('journal unavailable');
        expect(await store.getWebhook(mine.id)).toEqual(mine);
        await confirm(service.preview(subject).confirmation);
        for (const hook of [mine, detached]) expect(await store.getWebhook(hook.id)).toBeNull();
        for (const hook of [admin, other]) expect(await store.getWebhook(hook.id)).toEqual(hook);
        for (const table of ['webhook_custom_hooks','webhook_delivery_logs']) {
            const rows = db.prepare(`SELECT webhook_id FROM ${table} ORDER BY webhook_id`).all();
            expect(rows).toEqual([admin.id, other.id].sort().map(webhook_id => ({ webhook_id })));
        }
        await expect(store.createWebhook(input)).rejects.toThrow(/ACCOUNT_CLOSED/);
        expect(() => db.prepare("UPDATE webhook_registrations SET user_id='u' WHERE id=?").run(other.id))
            .toThrow(/ACCOUNT_CLOSED/);
        expect(() => db.prepare("INSERT INTO webhook_custom_hooks VALUES(?,'late')").run(mine.id))
            .toThrow(/ACCOUNT_CLOSED/);
        expect(() => db.prepare(`INSERT INTO webhook_delivery_logs(id,webhook_id,event_id,event_type,
            attempt,status,request_payload,created_at) VALUES('late',?,'e','thread.created',1,'pending','secret',0)`)
            .run(mine.id)).toThrow(/ACCOUNT_CLOSED/);
    });
    it('fences immediately, keeps the fence with intake off, resumes processor failure, validates quiet scans and rejects old snapshots', async () => {
        const old = snapshot('before.sqlite');
        const { receipt } = await confirm(service.preview(subject).confirmation);
        expect(wake).toHaveBeenCalledOnce();
        expect(status()).toMatchObject({ request_id: receipt, shared_review: 0, completed_at: null });
        expect(old()).toBe(1);
        const middle = snapshot('pending.sqlite');
        expect(middle()).toBe(0);
        journal.close();
        open(false);
        const release = registerDeletionService(service);
        try {
            expect(() => requireDeletionService()).toThrow(/unavailable/);
            expect(() => assertUserOpen('u')).toThrow(/unavailable/);
            expect(() => assertAccountOpen('clerk', subject.providerUserId)).toThrow(/unavailable/);
            expect(() => assertUserOpen('other')).not.toThrow();
            expect(() => requireUnenrolledStorage({ OR3_SQLITE_DB_PATH: join(dir,'db','main.sqlite') })).toThrow(/history/);
            mock.billing.mockRejectedValueOnce(new Error('provider error'));
            mock.legacy.mockResolvedValueOnce({ state: 'waiting', emptySince: 42 });
            await runDeletionTurn(ctx);
            expect(status()).toMatchObject({ identity_done: 1, billing_done: 0, secrets_done: 1, last_error: 'billing_done' });
            expect(mock.legacy).toHaveBeenCalledWith(expect.objectContaining({ workspaceId: 'mine' }));
            expect(mock.generations).toHaveBeenCalledOnce();
            expect(await runDeletionTurn(ctx)).toBe(false);
            clock += 60_000;
            await runDeletionTurn(ctx);
            expect(mock.legacy).toHaveBeenLastCalledWith(expect.objectContaining({ emptySince: 42 }));
            expect(status()).toMatchObject({ final_pass: 1, completed_at: null });
            mock.legacy.mockResolvedValueOnce({ state: 'pending', removed: 1 });
            await runDeletionTurn(ctx);
            expect(status()).toMatchObject({ completed_at: null });
            clock += 60_000;
            await runDeletionTurn(ctx);
            expect(status()).toMatchObject({ details: null, completed_at: clock, last_error: null });
            expect(() => assertAccountOpen('clerk', subject.providerUserId)).toThrow();
            expect(await runDeletionTurn(ctx)).toBe(false);
            expect(db.prepare('SELECT workspace_id FROM s_posts ORDER BY workspace_id').all())
                .toEqual([{workspace_id:'shared'}, {workspace_id:'theirs'}]);
            expect(middle()).toBe(1);
            expect(snapshot('complete.sqlite')()).toBe(0);
            expect(mock.erase).toHaveBeenCalledOnce();
            expect(mock.secrets).toHaveBeenCalledTimes(2);
        } finally { release(); }
    }, 30_000);
    it.each(['billing', 'secrets'] as const)('rechecks storage after an interrupted final %s check', async stage => {
        await confirm(service.preview(subject).confirmation);
        await runDeletionTurn(ctx);
        expect(status()).toMatchObject({ final_pass: 1, completed_at: null });
        mock[stage].mockRejectedValueOnce(new Error('temporary outage'));
        await runDeletionTurn(ctx);
        expect(mock.legacy).toHaveBeenCalledTimes(2);
        expect(status()).toMatchObject({ final_pass: 0, completed_at: null, last_error: stage + '_done' });
        // A previously empty prefix can contain a late upload when the provider returns.
        mock.legacy.mockResolvedValueOnce({ state: 'waiting', removed: 1, emptySince: 123 });
        clock += 3_600_000;
        await runDeletionTurn(ctx);
        await runDeletionTurn(ctx);
        expect(mock.legacy).toHaveBeenCalledTimes(3);
        expect(status()).toMatchObject({ completed_at: null });
        clock += 900_000;
        await runDeletionTurn(ctx);
        expect(mock.legacy).toHaveBeenLastCalledWith(expect.objectContaining({ emptySince: 123 }));
        expect(status()).toMatchObject({ completed_at: clock, last_error: null });
    });

    it('serializes workers, rejects an expired acknowledgment and recovers committed but unsealed intake', async () => {
        vi.spyOn(ctx.journal, 'seal').mockImplementationOnce(() => { throw new Error('interrupted'); });
        await expect(confirm(service.preview(subject).confirmation)).rejects.toThrow(/interrupted/);
        journal.close();
        open(false);
        let resolve!: () => void;
        mock.erase.mockImplementationOnce(() => new Promise<void>(done => { resolve = done; }));
        const first = runDeletionTurn(ctx);
        expect(await runDeletionTurn(ctx)).toBe(false);
        clock += 601_000;
        await runDeletionTurn(ctx);
        resolve();
        await first;
        expect(status()).toMatchObject({ final_pass: 1, last_error: null });
        expect(mock.generations).toHaveBeenCalledOnce();
        await runDeletionTurn(ctx);
        expect(status()).toMatchObject({ completed_at: clock });
    });
});
