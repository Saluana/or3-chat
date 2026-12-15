import { describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { HISTORY_MIGRATIONS } from '../docker/backup-inspect.mjs';
import { mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { audit, classify, expiryWindow } from '../audit/retention/policy';
import { inventory } from '../audit/retention/inventory';

const day = 86_400_000;
const end = Date.UTC(2026, 10, 1);
const rollout = end - day;
const due = end + 30 * day;
const fixture = resolve(import.meta.dirname, '../audit/retention/example.json');
const example = JSON.parse(readFileSync(fixture, 'utf8'));
type Row = Parameters<typeof classify>[0];
const expired: Row = { ...example.targets[0], provider: 'qualified', trash: { state: 'none' } };
const account = expired.billing!;
const active: Row = { ...example.targets[1], trash: { state: 'none' } };
const accepted = { state: 'accepted' as const, acceptedMs: end };

describe('retention projection', () => {
    it('honours the exact server cutoff in both units, including rollout and restore', () => {
        for (const trash of [accepted, { state: 'accepted_seconds' as const, acceptedSeconds: end / 1000 }]) {
            const row = { ...active, trash };
            expect(classify(row, due - 1, rollout).disposition).toBe('recoverable');
            expect(classify(row, due, rollout).disposition).toBe('projectedDue');
            expect(classify(row, due + 1, rollout).disposition).toBe('projectedDue');
            expect(classify(row, due, due).deadline).toBe(due + 30 * day);
        }
        expect(classify({ ...active, trash: { state: 'restored' } }, due, rollout).disposition).toBe('retain');
        expect(classify({ ...active, trash: { state: 'offline_pending' } }, due, rollout).deadline).toBeNull();
        expect(classify({ ...active, trash: accepted }, end - 1, rollout).reasons).toContain('future_acceptance');
    });

    it('uses the later recovery deadline and cancels stale expiry on renewed coverage', () => {
        const trash = { ...accepted, acceptedMs: end + day };
        expect(classify({ ...expired, trash }, due, rollout)).toMatchObject({ disposition: 'recoverable', deadline: due + day });
        expect(classify({ ...expired, trash: { ...accepted, acceptedMs: rollout } }, due - 1, rollout).deadline).toBe(due);
        expect(classify(active, due, rollout)).toMatchObject({ disposition: 'retain', entitlement: 'scheduled_cancellation' });
        for (const fields of [
            { status: 'active', paidUntilMs: due + 1 }, { status: 'active', graceUntilMs: due + 1 },
            { grantUntilMs: due + 1 }, { extensionUntilMs: due + 1 }, { trialEndsMs: due + 1, paidUntilMs: 0 },
        ] as const) {
            expect(classify({ ...expired, billing: { ...account, ...fields } }, due, rollout).disposition).toBe('retain');
        }
    });

    it('holds denied trials, missing facts, payment retries, pauses, review and incomplete reconciliation', () => {
        for (const fields of [
            { status: 'past_due' }, { status: 'active' }, { review: 'paused' }, { review: 'dispute' },
            { previousAccess: 'denied' }, { previousAccess: 'unknown' }, { review: 'pending_checkout' },
            { review: 'pending_support' }, { review: 'payment_retry' }, { confirmedFinalEndMs: null },
        ] as const) {
            expect(expiryWindow({ ...account, ...fields }, due, rollout).blocked).toBe(true);
        }
        expect(expiryWindow(null, due, rollout).blocked).toBe(true);
    });

    it('requires current, ordered delivery evidence and moves later reminders with the deadline', () => {
        const notices = account.notices!;
        const lateInitial = { ...notices, initialMs: end + day, sevenDaysMs: null, oneDayMs: null };
        expect(expiryWindow(account, due, rollout)).toEqual({ reason: 'expired', untilMs: due });
        expect(expiryWindow(account, due, due).blocked).toBe(true);
        expect(expiryWindow({ ...account, notices: lateInitial }, end + day, rollout).untilMs).toBe(due + day);
        for (const n of [null, lateInitial, { ...notices, revision: 1 }, { ...notices, oneDayMs: null },
            { ...notices, sevenDaysMs: end + day }, { ...notices, sevenDaysMs: due - day }]) {
            expect(expiryWindow({ ...account, notices: n }, due, rollout).blocked).toBe(true);
        }
        const late = { ...notices, sevenDaysMs: due - 6 * day, oneDayMs: due + day };
        expect(expiryWindow({ ...account, notices: late }, due + day, rollout)).toEqual({ reason: 'recovery', untilMs: due + 2 * day });
    });

    it('holds overdue Trash under uncertain overlapping expiry and extends a late initial window', () => {
        for (const notices of [null, { ...account.notices!, initialMs: null }, { ...account.notices!, sevenDaysMs: null }]) {
            const row = { ...expired, trash: accepted, billing: { ...account, notices } };
            const result = audit({ ...example, targets: [row] }, due + day);
            expect(result.byDisposition.excluded.count).toBe(1);
            expect(result.byDisposition.projectedDue.count).toBe(0);
            expect(result.earliestProjectedDue).toBeNull();
        }
        const notices = { revision: account.revision, initialMs: due, sevenDaysMs: null, oneDayMs: null };
        const row = { ...expired, trash: accepted, billing: { ...account, notices } };
        expect(classify(row, due, rollout)).toMatchObject({ disposition: 'recoverable', deadline: due + 30 * day });
    });

    it('counts each target once and preserves all concurrent exclusion reasons', () => {
        const report = audit(example, Date.UTC(2026, 11, 13));
        expect(report.deletionAuthorized).toBe(false);
        expect(report.totals).toEqual({ count: 3, knownBytes: 9216, unknownSizes: 1 });
        expect(report.byDisposition.excluded).toEqual({ count: 2, knownBytes: 8192, unknownSizes: 1 });
        expect(report.exclusions).toMatchObject({ provider_legacy: 1, hold_held: 1, references_live: 1,
            writes_in_flight: 1, ownership_shared: 1, size_unknown: 1, billing_unknown: 1 });
        expect(audit(example, Date.UTC(2026, 11, 13))).toEqual(report);
        for (const ownership of ['shared', 'unknown', 'transferred', 'member_only'] as const) {
            expect(classify({ ...expired, ownership }, due, rollout).disposition).toBe('excluded');
        }
        expect(audit({ ...example, targets: [expired] }, due).earliestProjectedDue).toBe(new Date(due).toISOString());
    });

    it('rejects untyped clocks, duplicate physical target ordinals, unsafe sums and extra data', () => {
        for (const targets of [[expired, expired], [{ ...active, email: 'private' }],
            [{ ...active, trash: { state: 'accepted', acceptedMs: end / 1000 } }],
            [{ ...expired, bytes: Number.MAX_SAFE_INTEGER }, active]]) {
            expect(() => audit({ ...example, targets }, due)).toThrow();
        }
    });
});

function withFixture(fn: (dir: string) => void) {
    const dir = mkdtempSync(join(tmpdir(), 'or3-retention-test-'));
    try { fn(dir); } finally { rmSync(dir, { recursive: true, force: true }); }
}

function cli(...args: string[]) {
    const script = resolve(import.meta.dirname, '../audit/retention.ts');
    return spawnSync(process.execPath, ['--import', 'tsx', script, ...args], { encoding: 'utf8', timeout: 10_000 });
}

describe('read-only inventory', () => {
    it('reads a real migrated provider snapshot without changing bytes or disclosing identifiers', async () => {
        const provider = new URL('../../node_modules/or3-provider-sqlite/dist/runtime/server/db/', import.meta.url);
        const store = await import(/* @vite-ignore */ new URL('kysely.js', provider).href);
        const { runMigrations } = await import(/* @vite-ignore */ new URL('migrate.js', provider).href);
        // The provider uses a singleton. Never migrate an already open store.
        expect(() => store.getSqliteDb()).toThrow(/not initialized/);
        const dir = mkdtempSync(join(tmpdir(), 'or3-retention-provider-'));
        const path = join(dir, 'offline?#.db');
        try {
            try {
                const db = await store.initializeSqliteDb({ path, driver: 'better-sqlite3' });
                const opened = store.getRawDb().prepare('PRAGMA database_list').get();
                expect(realpathSync(opened.file)).toBe(realpathSync(path));
                await runMigrations(db);
                // Use real consumed-upload triggers to populate retained_storage.
                store.getRawDb().exec(`
                    INSERT INTO users(id) VALUES ('owner'), ('guest');
                    INSERT INTO workspaces(id,name,owner_user_id,deleted) VALUES
                        ('secret','private','owner',0), ('removed','archived','owner',1);
                    INSERT INTO workspace_members(id,workspace_id,user_id,role) VALUES
                        ('1','secret','owner','owner'), ('2','secret','guest','editor'), ('3','removed','guest','editor');
                    INSERT INTO upload_intents(id,workspace_id,hash,mime_type,size_bytes,reserved_bytes,
                        expires_at,status,created_at,consumed_at) VALUES
                        ('a','secret','one','text/plain',1024,0,10,'consumed',1,2),
                        ('b','missing','two','text/plain',512,0,10,'consumed',1,2),
                        ('c','removed','three','text/plain',256,0,10,'consumed',1,2),
                        ('d','secret','four','text/plain',256,256,10,'active',1,NULL);`);
                expect(() => inventory(path, due)).toThrow('Sidecar');
            } finally {
                await store.destroySqliteDb();
            }
            const original = readFileSync(path);
            const snapshot = inventory(path, due);
            expect(snapshot).toMatchObject({ deletionAuthorized: false, migrationCount: HISTORY_MIGRATIONS.length,
                retained: { targets: 3, ledgerBytes: 1792, withoutVerifiedHead: 3, missingOwner: 1,
                    sharedWorkspace: 1, deletedWorkspace: 1 },
                generations: { total: 0, verified: 0 }, transfers: { activeIntents: 1, unsettledGenerations: 0 } });
            expect(JSON.stringify(snapshot)).not.toContain('secret');
            const run = cli('--sqlite-snapshot', path, '--as-of', new Date(due).toISOString());
            expect(run.status, run.stderr).toBe(0);
            expect(JSON.parse(run.stdout)).toEqual(snapshot);
            expect(readFileSync(path).equals(original)).toBe(true);
            expect(readdirSync(dir)).toEqual(['offline?#.db']);
            symlinkSync(path, join(dir, 'link'));
            expect(() => inventory(join(dir, 'link'), due)).toThrow();
            const newer = new DatabaseSync(path);
            try { newer.exec("INSERT INTO kysely_migration(name,timestamp) VALUES('future','unknown')"); }
            finally { newer.close(); }
            expect(() => inventory(path, due)).toThrow('Unsupported inventory migration history');
        } finally {
            rmSync(dir, { recursive: true, force: true });
        }
    });

    it('refuses bad input without echoing secrets, paths or malformed clocks', () => withFixture(dir => {
        const path = join(dir, 'do-not-log-this');
        writeFileSync(path, '{"private":"also-do-not-log"}');
        const iso = '2026-12-13T12:00:00Z';
        for (const [flag, input, date] of [['--input', path, iso], ['--sqlite-snapshot', path, iso],
            ['--input', fixture, '2026-02-30T12:00:00Z'], ['--input', fixture, '2026-01-01']] as const) {
            const run = cli(flag, input, '--as-of', date);
            expect(run.status).toBe(1);
            expect(run.stdout).toBe('');
            expect(run.stderr).toContain('Audit refused');
            expect(run.stderr).not.toContain('do-not-log');
        }
        const valid = cli('--input', fixture, '--as-of', iso);
        expect(valid.status, valid.stderr).toBe(0);
        expect(JSON.parse(valid.stdout)).toEqual(audit(example, Date.parse(iso)));
    }));
});
