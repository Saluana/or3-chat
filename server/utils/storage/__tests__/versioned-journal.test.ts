import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import type { ExternalStorageGenerationUploadCoordinatorV1 } from '../../../storage/gateway/generation-upload';
import { assertVersionedJournalGuard, initializeVersionedJournal, openVersionedJournal } from '../versioned-journal';
import { versionedStorageScopeId } from '../versioned-runtime-config';

const provider = new URL('../../../../node_modules/or3-provider-sqlite/dist/runtime/server/', import.meta.url);
const endpoint = 'https://storage.invalid';
const bucket = 'offline-test';

async function fixture() {
    const store = await import(/* @vite-ignore */ new URL('db/kysely.js', provider).href);
    const { runMigrations } = await import(/* @vite-ignore */ new URL('db/migrate.js', provider).href);
    const { SqliteExternalStorageGenerationUploadCoordinator } = await import(/* @vite-ignore */
        new URL('storage/sqlite-generation-upload-coordinator.js', provider).href);
    expect(() => store.getSqliteDb()).toThrow(/not initialized/);
    const dir = mkdtempSync(join(tmpdir(), 'or3-offline-'));
    for (const name of ['db', 'independent']) mkdirSync(join(dir, name), { mode: 0o700 });
    const dbPath = join(dir, 'db', 'primary?#.sqlite');
    const path = join(dir, 'independent', 'claims?#.sqlite');
    const namespaceId = randomUUID();
    const scopeId = versionedStorageScopeId({ endpoint, bucket, keyPrefix: '' });
    const generationId = randomUUID();
    const hash = 'a'.repeat(64);
    const spec = {
        workspaceId: 'test-workspace', hash: 'sha256:' + hash, generationId, userId: 'owner',
        intentId: randomUUID(), sizeBytes: 18, mimeType: 'text/plain', namespaceId,
        storageId: ['or3-generations-v1', namespaceId, 'test-workspace', generationId, hash].join('/'),
        expiresInSeconds: 60,
    };
    const key = { ...spec, claimId: randomUUID(), retentionSeconds: 0 };
    let journal: ReturnType<typeof openVersionedJournal> | undefined;
    async function close() {
        journal?.close();
        await store.destroySqliteDb();
        rmSync(dir, { recursive: true, force: true });
    }
    function cli(database: string, ...args: string[]) {
        return spawnSync(process.execPath, [
            '--import', 'tsx', 'scripts/storage/init-generation-journal.ts', '--database', database,
            '--namespace', namespaceId, '--endpoint', endpoint, '--bucket', bucket, '--journal', path, ...args,
        ], { encoding: 'utf8' });
    }
    try {
        await runMigrations(await store.initializeSqliteDb({ path: dbPath, driver: 'better-sqlite3', journalMode: 'WAL', synchronous: 'FULL' }));
        const database = store.getRawDb();
        const source: ExternalStorageGenerationUploadCoordinatorV1 = new SqliteExternalStorageGenerationUploadCoordinator({
            storageProviderId: 's3', database,
        });
        const options = { database, path, namespaceId, scopeId, cleanupEnabled: true };
        function restart(cleanupEnabled = true) {
            journal?.close();
            journal = openVersionedJournal({ ...options, cleanupEnabled });
            return journal.guard(source);
        }
        function snapshot(name: string) {
            const dest = join(dir, 'db', name);
            database.prepare('VACUUM INTO ?').run(dest);
            return dest;
        }
        async function publish() {
            await source.reserveGenerationUpload(spec);
            const ready = { ...spec, readyReceiptId: randomUUID() };
            await source.markGenerationUploadReady(ready);
            await source.publishGenerationUpload(ready);
        }
        function materialize() {
            database.prepare('INSERT INTO s_file_meta(workspace_id,id,data_json,deleted) VALUES (?,?,?,0)')
                .run(spec.workspaceId, hash, JSON.stringify({ hash, storage_id: spec.storageId, size_bytes: 18, mime_type: spec.mimeType }));
        }
        return { source, key, options, cli, restart, snapshot, publish, materialize, close };
    } catch (error) { await close(); throw error; }
}

describe('S3 deletion journal, offline SQLite recovery rehearsal', () => {
    it('refuses pre-deletion backups and accepts the isolated post-deletion checkpoint without rewriting it', async () => {
        const f = await fixture();
        try {
            const { database, path } = f.options;
            const initial = f.snapshot('initial.sqlite');
            expect(f.cli(initial, '--new').status).toBe(1);
            expect(f.cli(initial).status).toBe(0);
            expect(f.cli(initial).status).toBe(1);
            copyFileSync(path, path + '.old');
            let guarded = f.restart();
            await f.publish();
            f.materialize();
            expect(await guarded.claimGeneration(f.key)).toMatchObject({ status: 'blocked' });
            const old = f.snapshot('live.sqlite');
            database.exec('UPDATE s_file_meta SET deleted=1');
            expect(await guarded.claimGeneration(f.key)).toMatchObject({ status: 'claimed' });
            const mid = f.snapshot('claimed.sqlite');
            guarded = f.restart();
            expect(await guarded.getGeneration(f.key)).toMatchObject({ state: 'claimed' });
            await guarded.completeDeletion(f.key);
            expect(await f.restart().getGeneration(f.key)).toMatchObject({ state: 'deleted' });
            for (const prior of [initial, old, mid]) {
                const result = f.cli(prior, '--verify');
                expect(result.status).toBe(1);
                expect(result.stderr).not.toContain(prior);
            }
            const current = f.snapshot('complete.sqlite');
            const bytes = readFileSync(current);
            const journalBytes = readFileSync(path);
            const verification = f.cli(current, '--verify');
            expect(verification.status).toBe(0);
            expect(JSON.parse(verification.stdout)).toEqual({ ok: true, action: 'verified', sealed: 1 });
            expect(readFileSync(current)).toEqual(bytes);
            expect(readFileSync(path)).toEqual(journalBytes);
            expect(() => openVersionedJournal({ ...f.options, path: path + '.old' })).toThrow();
            expect(() => initializeVersionedJournal({ ...f.options, path: path + '.replacement' })).toThrow();
        } finally { await f.close(); }
    }, 30000);

    it('only permits physical effects after sealing the provider claim and resumes interrupted finalization', async () => {
        const f = await fixture();
        try {
            initializeVersionedJournal(f.options);
            await f.publish();
            f.materialize();
            f.options.database.exec('UPDATE s_file_meta SET deleted=1');
            let c = f.restart();
            const real = f.source.claimGeneration.bind(f.source);
            vi.spyOn(f.source, 'claimGeneration').mockImplementationOnce(async input => {
                await real(input);
                throw new Error('interrupted claim');
            });
            await expect(c.claimGeneration(f.key)).rejects.toThrow('interrupted claim');
            c = f.restart();
            await expect(c.getGeneration(f.key)).rejects.toThrow(/journal/);
            expect(await c.claimGeneration(f.key)).toMatchObject({ status: 'replayed' });
            expect(await c.getGeneration(f.key)).toMatchObject({ state: 'claimed' });
            const finish = f.source.completeDeletion.bind(f.source);
            vi.spyOn(f.source, 'completeDeletion').mockImplementationOnce(async input => {
                await finish(input);
                throw new Error('interrupted completion');
            });
            await expect(c.completeDeletion(f.key)).rejects.toThrow('interrupted completion');
            c = f.restart();
            await c.completeDeletion(f.key);
            expect(await f.restart().getGeneration(f.key)).toMatchObject({ state: 'deleted' });
        } finally { await f.close(); }
    });

    it.each(['published', 'ready', 'restore'])('binds %s abandonment to the exact reservation across restarts', async stage => {
        const f = await fixture();
        try {
            initializeVersionedJournal(f.options);
            const key = { ...f.key };
            if (stage === 'ready') {
                await f.source.reserveGenerationUpload(key);
                await f.source.markGenerationUploadReady({ ...key, readyReceiptId: randomUUID() });
            } else {
                await f.publish();
                if (stage === 'restore') {
                    f.materialize();
                    f.options.database.exec('UPDATE s_file_meta SET deleted=1');
                    key.intentId = randomUUID();
                    await f.source.reserveGenerationRestore(key);
                }
            }
            f.options.database.function('unixepoch', () => Math.floor(Date.now() / 1000) + 120);
            expect(await f.restart().claimAbandonedGenerationUpload(key)).toMatchObject({ status: 'claimed' });
            expect(await f.restart().getGenerationUploadClaim(key)).toMatchObject({ state: 'abandon_claimed' });
            await f.restart().completeGenerationUploadAbandonment(key);
            expect(await f.restart().getGenerationUploadClaim(key)).toMatchObject({ state: 'abandoned' });
        } finally { await f.close(); }
    });

    it('requires a private independent matching journal and revokes cleanup authority on loss', async () => {
        const f = await fixture();
        try {
            const { path } = f.options;
            expect(() => openVersionedJournal(f.options)).toThrow();
            expect(() => initializeVersionedJournal({ ...f.options, path: join(path, '../../db/journal') })).toThrow();
            const fresh = join(path, '../../db/new.sqlite');
            expect(f.cli(fresh, '--new').status).toBe(0);
            expect(f.cli(fresh, '--new').status).toBe(1);
            expect(() => openVersionedJournal({ ...f.options, scopeId: '0'.repeat(64) })).toThrow();
            expect(() => openVersionedJournal({ ...f.options, namespaceId: randomUUID() })).toThrow();
            expect(() => assertVersionedJournalGuard(f.source)).toThrow();
            const disabled = f.restart(false);
            expect(() => assertVersionedJournalGuard(disabled)).toThrow();
            await expect(disabled.claimGeneration(f.key)).rejects.toThrow(/journal/);
            const c = f.restart();
            assertVersionedJournalGuard(c);
            renameSync(path, path + '.missing');
            expect(() => assertVersionedJournalGuard(c)).toThrow();
            await expect(c.claimGeneration(f.key)).rejects.toThrow();
            expect(() => openVersionedJournal(f.options)).toThrow();
        } finally { await f.close(); }
    });
});
