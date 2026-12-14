import { lstatSync, realpathSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { HISTORY_MIGRATIONS } from '../../docker/backup-inspect.mjs';

function assertIsolated(path: string) {
    for (const suffix of ['-wal', '-shm', '-journal']) {
        if (lstatSync(path + suffix, { throwIfNoEntry: false })) throw new Error('Sidecar found');
    }
    const stat = lstatSync(path);
    if (!stat.isFile() || stat.nlink !== 1 || !stat.size) throw new Error('Expected standalone snapshot');
    return stat;
}

/**
 * Standalone, offline SQLite backup only. Never instantiate a runtime store:
 * its constructor may apply migrations, reconcile usage or create account rows.
 * No chat, filename, provider key, vault or billing payload is selected.
 */
export function inventory(input: string, asOf: number) {
    if (lstatSync(input).isSymbolicLink()) throw new Error('Expected a regular file');
    const path = realpathSync(input);
    const before = assertIsolated(path);
    const url = pathToFileURL(path);
    url.search = 'mode=ro&immutable=1';
    const db = new DatabaseSync(url.href, { readOnly: true, defensive: true, allowExtension: false });
    try {
        db.exec('PRAGMA trusted_schema=OFF; PRAGMA temp_store=MEMORY; PRAGMA query_only=ON;');
        const tables = ['kysely_migration', 'users', 'retained_storage', 'storage_object_heads', 'storage_object_generations',
            'workspace_members', 'workspaces', 'upload_intents', 'storage_generation_uploads'];
        const table = db.prepare("SELECT 1 FROM pragma_table_list WHERE schema='main' AND type='table' AND name=?");
        if (!tables.every(name => table.get(name))) throw new Error('Unsupported inventory schema');
        const migrations = db.prepare(`SELECT CASE WHEN length(CAST(name AS BLOB)) <= 128 THEN name END AS name
            FROM kysely_migration ORDER BY name LIMIT ?`).all(HISTORY_MIGRATIONS.length + 1);
        if (migrations.length !== HISTORY_MIGRATIONS.length || migrations.some((row, i) => row.name !== HISTORY_MIGRATIONS[i])) {
            throw new Error('Unsupported inventory migration history');
        }
        if (db.prepare('PRAGMA quick_check(1)').get()?.quick_check !== 'ok') throw new Error('Invalid SQLite snapshot');
        function count(sql: string) {
            const row = db.prepare(sql).get();
            if (!row) throw new Error('No aggregate');
            for (const n of Object.values(row)) {
                if (typeof n !== 'number' || !Number.isSafeInteger(n) || n < 0) throw new Error('Unsafe total');
            }
            return row;
        }
        // Generation rows and upload intents overlap the retained ledger.
        // These independent aggregates must never be summed into a byte total.
        const retained = count(`SELECT COUNT(*) AS targets, COALESCE(SUM(r.size_bytes),0) AS ledgerBytes,
            COUNT(*) FILTER (WHERE typeof(r.size_bytes) <> 'integer' OR r.size_bytes < 0) AS invalidSizes,
            COUNT(*) FILTER (WHERE g.generation_id IS NULL) AS withoutVerifiedHead,
            COUNT(*) FILTER (WHERE owner.id IS NULL OR owner.id='') AS missingOwner,
            COUNT(*) FILTER (WHERE w.deleted != 0) AS deletedWorkspace,
            COUNT(*) FILTER (WHERE w.deleted=0 AND EXISTS (SELECT 1 FROM workspace_members AS m
                WHERE m.workspace_id = w.id AND m.user_id != w.owner_user_id)) AS sharedWorkspace
            FROM retained_storage AS r
            LEFT JOIN workspaces AS w ON w.id = r.workspace_id
            LEFT JOIN users AS owner ON owner.id = w.owner_user_id
            LEFT JOIN storage_object_heads AS h ON h.workspace_id = r.workspace_id AND h.hash = r.hash
            LEFT JOIN storage_object_generations AS g ON g.generation_id = h.generation_id
                AND g.workspace_id = r.workspace_id AND g.hash = r.hash AND g.size_bytes = r.size_bytes
                AND g.state = 'verified'`);
        if (retained.invalidSizes) throw new Error('Invalid ledger size');
        const generations = count(`SELECT COUNT(*) AS total,
            COUNT(*) FILTER (WHERE state='verified') AS verified,
            COUNT(*) FILTER (WHERE state='claimed') AS claimed,
            COUNT(*) FILTER (WHERE state='deleted') AS recordedDeleted
            FROM storage_object_generations`);
        const transfers = count(`SELECT
            (SELECT COUNT(*) FROM upload_intents WHERE status = 'active') AS activeIntents,
            (SELECT COUNT(*) FROM storage_generation_uploads
                WHERE state NOT IN ('abandoned', 'materialized')) AS unsettledGenerations`);
        const after = assertIsolated(path);
        if (before.ino !== after.ino || before.ctimeMs !== after.ctimeMs || before.size !== after.size) {
            throw new Error('Snapshot changed');
        }
        return {
            schemaVersion: 1, mode: 'sqlite-inventory', deletionAuthorized: false,
            asOf: new Date(asOf).toISOString(), migrationCount: migrations.length, retained, generations, transfers,
            unverified: ['physical_objects', 'server_trash_acceptance', 'entitlements', 'notice_delivery',
                'reference_safety', 'provider_erasure', 'backup_expiry'],
        };
    } finally {
        db.close();
    }
}
