import { createHash } from 'node:crypto';
import { statSync } from 'node:fs';

/** A namespace cannot move between stores by changing deployment settings. */
export function versionedStorageScopeId(input: { endpoint: string; bucket: string; keyPrefix: string }) {
    const endpoint = new URL(input.endpoint).href.replace(/\/+$/, '');
    return createHash('sha256').update(JSON.stringify([
        endpoint, input.bucket, input.keyPrefix.replace(/^\/+|\/+$/g, ''),
    ])).digest('hex');
}

export function readVersionedStorageMode(env: NodeJS.ProcessEnv = process.env) {
    const namespaceId = env.OR3_STORAGE_S3_GENERATION_NAMESPACE_ID;
    const cleanup = env.OR3_STORAGE_S3_GENERATION_CLEANUP_ENABLED;
    const journalPath = env.OR3_STORAGE_S3_GENERATION_JOURNAL_PATH;
    if (cleanup !== undefined && cleanup !== 'true' && cleanup !== 'false') {
        throw new Error('Invalid S3 generation cleanup flag. Use true or false.');
    }
    const deletion = env.OR3_ACCOUNT_DELETION_ENABLED;
    if (deletion !== undefined && deletion !== 'true' && deletion !== 'false') {
        throw new Error('Invalid account deletion flag. Use true or false.');
    }
    if (deletion === 'true' && !namespaceId) throw new Error('Account deletion requires versioned SQLite and S3 storage.');
    if (!namespaceId && !journalPath && cleanup !== 'true') return null;
    if (!namespaceId || !/^[\da-f]{8}-[\da-f]{4}-4[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/.test(namespaceId)) {
        throw new Error('S3 generations require a stable, lowercase UUID v4 namespace.');
    }
    if (!journalPath?.trim()) throw new Error('S3 generations require an independent recovery journal.');
    if (env.OR3_STORAGE_FS_CLEANUP_NAMESPACE_ID) throw new Error('Cannot activate two storage generation providers.');
    return { namespaceId, cleanupEnabled: cleanup === 'true', journalPath };
}

/** A disabled or switched storage profile must not run legacy writers against
 * enrolled data. Read only existing local files, without loading any provider,
 * opening another Kysely singleton, creating a DB, or running migrations. */
export function requireUnenrolledStorage(env: NodeJS.ProcessEnv = process.env) {
    const file = env.OR3_SQLITE_DB_PATH;
    const driver = env.OR3_SQLITE_DRIVER?.trim().toLowerCase() ?? '';
    if (!['', 'sqlite', 'better', 'better-sqlite3', 'bun', 'bun:sqlite'].includes(driver)
        || !file || file === ':memory:' || !statSync(file, { throwIfNoEntry: false })) return;
    const { DatabaseSync } = process.getBuiltinModule('node:sqlite');
    const db = new DatabaseSync(file, { readOnly: true, allowExtension: false, defensive: true });
    try {
        db.exec('PRAGMA trusted_schema=OFF; PRAGMA busy_timeout=2000');
        if (db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name IN ('account_deletions','closed_users')").get()) {
            throw new Error('Account deletion history requires the original S3 namespace and recovery journal.');
        }
        for (const table of ['storage_object_generations', 'storage_generation_uploads']) {
            if (db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table) &&
                db.prepare(`SELECT 1 FROM ${table} WHERE storage_provider_id='s3' LIMIT 1`).get()) {
                throw new Error('S3 generation history exists. Restore the namespace and journal before restarting.');
            }
        }
    } finally { db.close(); }
}
