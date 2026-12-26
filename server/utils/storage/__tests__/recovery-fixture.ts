import { createHash, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, vi } from 'vitest';
import { destroySqliteDb, getRawDb, initializeSqliteDb } from '~~/node_modules/or3-provider-sqlite/dist/runtime/server/db/kysely.js';
import { runMigrations } from '~~/node_modules/or3-provider-sqlite/dist/runtime/server/db/migrate.js';
import { SqliteExternalStorageGenerationUploadCoordinator } from '~~/node_modules/or3-provider-sqlite/dist/runtime/server/storage/sqlite-generation-upload-coordinator.js';
import { createS3GenerationGateway } from '~~/node_modules/or3-provider-s3/dist/runtime/server/storage/s3-generation-gateway.js';
import type { S3GenerationStore } from '~~/node_modules/or3-provider-s3/dist/runtime/server/storage/s3-generations.js';
import { createVersionedStorageAdapter } from '../versioned-adapter';
import { initializeVersionedJournal, openVersionedJournal } from '../versioned-journal';
import type { VersionedStorageDependencies } from '../../../../packages/versioned-storage/runtime/server/versioned-runtime';
import { S3_RETENTION_SECONDS } from '../retention-policy';

export const payload = Buffer.from('recovery fixture');
export const spec = {
    workspaceId: 'workspace', hash: createHash('sha256').update(payload).digest('hex'), generationId: randomUUID(),
    sizeBytes: payload.length, mimeType: 'text/plain',
};

export async function fixture(store: S3GenerationStore, scopeId = 'a'.repeat(64)) {
    expect(() => getRawDb()).toThrow();
    const directory = await mkdtemp(join(tmpdir(), 'or3-recovery-'));
    vi.stubEnv('OR3_STORAGE_RETENTION_WORKSPACES', spec.workspaceId);
    vi.stubEnv('OR3_STORAGE_S3_GENERATION_CLEANUP_ENABLED', 'true');
    const path = join(directory, 'db', 'canonical.sqlite');
    const namespaceId = store.namespaceId;
    const binding = { namespaceId, scopeId, path: join(directory, 'journal', 'checkpoint.sqlite') };
    const key = { ...spec, userId: 'owner', intentId: randomUUID(), namespaceId, storageId: store.storageId(spec), expiresInSeconds: 300 };
    const bounds = { workspaceId: key.workspaceId, retentionSeconds: S3_RETENTION_SECONDS, limit: 25 };
    const input = { ...bounds, generationIds: [spec.generationId] };
    let journal: ReturnType<typeof openVersionedJournal> | undefined;
    let elapsed = 0;
    // Only the fixture coordinator's retention clock moves. S3 signatures
    // and canonical metadata triggers still use the real current time.
    class Clock extends SqliteExternalStorageGenerationUploadCoordinator {
        protected override now() { return super.now() + elapsed; }
    }
    async function close() {
        journal?.close();
        journal = undefined;
        await destroySqliteDb();
    }
    async function dispose() {
        vi.unstubAllEnvs();
        await close();
        await rm(directory, { recursive: true, force: true });
    }
    async function open(fresh: boolean) {
        const db = await initializeSqliteDb({ path, driver: 'better-sqlite3', journalMode: 'WAL', synchronous: 'FULL' });
        const database = getRawDb();
        const main = database.prepare("SELECT file FROM pragma_database_list WHERE name='main'").get() as { file: string };
        expect(await realpath(main.file)).toBe(await realpath(path));
        await runMigrations(db);
        if (fresh) initializeVersionedJournal({ ...binding, database });
        journal = openVersionedJournal({ ...binding, database, cleanupEnabled: true });
        const source = new Clock({ storageProviderId: 's3', database });
        const coordinator = journal.guard(source);
        const sync = { id: 'sqlite', queryCanonicalStorage: vi.fn() } as unknown as VersionedStorageDependencies['sync'];
        const gateway = createS3GenerationGateway({
            enabled: true, cleanupEnabled: true, resolve: () => ({ store, coordinator, sync, namespaceId, syncProviderId: sync.id }),
        });
        const deps = { store, coordinator, getRawDb, sync, namespaceId, cleanupEnabled: true, legacy: gateway.adapter,
            gateway, uploadLifetimeSeconds: 300, maxUploadBytes: 1024 };
        const qualified = createVersionedStorageAdapter(deps).externalStorageGenerations!;
        return {
            key, input, bounds, source, coordinator, deps, database, journal,
            advance(seconds: number) { elapsed += seconds; },
            async restart() { await close(); return open(false); },
            dispose,
            reserve: () => coordinator.reserveGenerationUpload(key),
            reclaim: () => qualified.reclaimBatch!(input, coordinator),
            recover: () => qualified.recoverUploads!(bounds, coordinator),
            usage: () => database.prepare('SELECT used_bytes FROM storage_usage WHERE workspace_id=?').get(spec.workspaceId),
            materialize() {
                database.prepare('INSERT INTO s_file_meta(workspace_id,id,data_json,deleted) VALUES (?,?,?,0)')
                    .run(spec.workspaceId, spec.hash, JSON.stringify({ hash: spec.hash, storage_id: key.storageId, size_bytes: key.sizeBytes, mime_type: spec.mimeType }));
            },
            trash: () => database.prepare('UPDATE s_file_meta SET deleted=1 WHERE workspace_id=? AND id=?').run(spec.workspaceId, spec.hash),
        };
    }
    try {
        await mkdir(join(directory, 'db'), { mode: 0o700 });
        await mkdir(join(directory, 'journal'), { mode: 0o700 });
        return await open(true);
    } catch (error) {
        await dispose();
        throw error;
    }
}

// Both the offline and live lanes crash between removal and acknowledgement,
// reopen both real databases, then enter through the same host dispatcher.
export async function interruption(f: Awaited<ReturnType<typeof fixture>>, checkRemoved: () => Promise<void>) {
    f.materialize();
    f.trash();
    expect(await f.reclaim()).toMatchObject({ blocked: 1 });
    f.advance(S3_RETENTION_SECONDS + 1);
    vi.spyOn(f.source, 'completeDeletion').mockRejectedValueOnce(new Error('interrupted'));
    expect(await f.reclaim()).toMatchObject({ pending: 1, completed: 0 });
    const claim = await f.coordinator.getGeneration(f.key);
    expect(claim?.state).toBe('claimed');
    expect(f.usage()).toEqual({ used_bytes: payload.length });
    await checkRemoved();
    const resumed = await f.restart();
    expect(await resumed.reclaim()).toMatchObject({ completed: 1, pending: 0 });
    expect(await resumed.coordinator.getGeneration(f.key)).toMatchObject({ state: 'deleted', claimId: claim!.claimId });
    resumed.journal.verify();
    expect(resumed.usage()).toEqual({ used_bytes: 0 });
    expect(await resumed.reclaim()).toMatchObject({ blocked: 1 });
}
