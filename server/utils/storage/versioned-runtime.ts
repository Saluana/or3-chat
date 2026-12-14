import { GetBucketVersioningCommand, S3Client } from '@aws-sdk/client-s3';
import { validateS3StorageConfig } from '~~/node_modules/or3-provider-s3/dist/runtime/server/storage/s3-config.js';
import { S3GenerationStore } from '~~/node_modules/or3-provider-s3/dist/runtime/server/storage/s3-generations.js';
import { createS3GenerationGateway } from '~~/node_modules/or3-provider-s3/dist/runtime/server/storage/s3-generation-gateway.js';
import { getRawDb, getSqliteDriver, initializeSqliteDb } from '~~/node_modules/or3-provider-sqlite/dist/runtime/server/db/kysely.js';
import { runMigrations } from '~~/node_modules/or3-provider-sqlite/dist/runtime/server/db/migrate.js';
import { SqliteExternalStorageGenerationUploadCoordinator } from '~~/node_modules/or3-provider-sqlite/dist/runtime/server/storage/sqlite-generation-upload-coordinator.js';
import { SqliteSyncGatewayAdapter } from '~~/node_modules/or3-provider-sqlite/dist/runtime/server/sync/sqlite-sync-gateway-adapter.js';
import type { StorageGatewayAdapter } from '../../storage/gateway/types';
import type { SyncGatewayAdapter } from '../../sync/gateway/types';
import { getActiveSyncGatewayAdapter, registerSyncGatewayPairing } from '../../sync/gateway/registry';
import { getActiveStorageGatewayAdapter, registerStorageGatewayPairing } from '../../storage/gateway/registry';
import { readVersionedStorageMode, requireUnenrolledStorage, versionedStorageScopeId } from './versioned-runtime-config';
import { guardedPush, installVersionedWriteGuards } from './versioned-runtime-guards';
import { openVersionedJournal } from './versioned-journal';
import { createVersionedStorageAdapter } from './versioned-adapter';

export interface VersionedStorageDependencies {
    legacy: StorageGatewayAdapter;
    gateway: ReturnType<typeof createS3GenerationGateway>;
    store: S3GenerationStore;
    coordinator: SqliteExternalStorageGenerationUploadCoordinator;
    getRawDb: typeof getRawDb;
    sync: SyncGatewayAdapter;
    namespaceId: string;
    cleanupEnabled: boolean;
    uploadLifetimeSeconds: number;
    maxUploadBytes: number;
}

type Runtime = Parameters<typeof validateS3StorageConfig>[0];
type Prepared = Omit<VersionedStorageDependencies, 'legacy' | 'sync' | 'gateway'>;

function installPairing(deps: Prepared) {
    const original = getActiveSyncGatewayAdapter();
    // A locally substituted provider may have its own DB singleton. Never
    // coordinate a different connection from the one used by canonical sync.
    if (!(original instanceof SqliteSyncGatewayAdapter) || original.id !== 'sqlite' ||
        !original.queryCanonicalStorage || original.storageGenerationCoordinator) {
        throw new Error('S3 generations require the matching installed SQLite sync provider.');
    }
    const push = guardedPush(original, deps.getRawDb);
    const sync: SyncGatewayAdapter = new Proxy(original, {
        get(target, key) {
            if (key === 'push') return push;
            if (key === 'storageGenerationCoordinator') return deps.coordinator;
            if (key === 'capabilities') return { ...target.capabilities, externalStorageGenerations: 'v1' };
            const value: unknown = Reflect.get(target, key, target);
            return typeof value === 'function' ? value.bind(target) : value;
        },
    });
    const gateway = createS3GenerationGateway({
        enabled: true, cleanupEnabled: deps.cleanupEnabled,
        resolve: () => ({ ...deps, sync, syncProviderId: 'sqlite' }),
    });
    const releaseSync = registerSyncGatewayPairing(adapter => {
        if (adapter.id !== 'sqlite') return adapter;
        if (adapter !== original) throw new Error('The bound SQLite sync provider changed.');
        return sync;
    });
    let releaseStorage: (() => void) | undefined;
    try {
        releaseStorage = registerStorageGatewayPairing(legacy => legacy.id === 's3'
            ? createVersionedStorageAdapter({ ...deps, sync, gateway, legacy }) : legacy);
        if (getActiveStorageGatewayAdapter()?.id !== 's3') throw new Error('S3 storage provider is not active.');
    } catch (error) {
        releaseStorage?.();
        releaseSync();
        throw error;
    }
    return () => { releaseStorage(); releaseSync(); };
}

/** Called at module initialization by the SQLite + S3 server profile only.
 * Fallible asynchronous preparation ends before Nitro can run worker plugins.
 * The returned synchronous installer runs after the two providers register. */
export async function prepareVersionedStorage(runtime: Runtime) {
    const mode = readVersionedStorageMode();
    if (!mode) {
        requireUnenrolledStorage();
        return null;
    }
    if (getSqliteDriver() !== 'better-sqlite3' || !runtime.auth.enabled || !runtime.sync.enabled || runtime.sync.provider !== 'sqlite' ||
        !runtime.storage.enabled || runtime.storage.provider !== 's3' ||
        runtime.public.sync.provider !== 'sqlite' || runtime.public.storage.provider !== 's3') {
        throw new Error('S3 generations require authenticated local SQLite sync and S3 storage.');
    }
    const { config, isValid } = validateS3StorageConfig(runtime);
    const { endpoint, bucket, keyPrefix, region, accessKeyId, secretAccessKey, sessionToken, forcePathStyle } = config;
    if (!isValid || !endpoint || !bucket || !region || !accessKeyId || !secretAccessKey) {
        throw new Error('Invalid versioned S3 configuration. An explicit endpoint and credentials are required.');
    }
    const { namespaceId, cleanupEnabled, journalPath } = mode;
    // Reuse the pinned provider singleton and its migration gate. Calling the
    // provider's idempotent migrations here also supports fresh databases.
    await runMigrations(await initializeSqliteDb());
    const database = getRawDb();
    const coordinator = new SqliteExternalStorageGenerationUploadCoordinator({ storageProviderId: 's3', database });
    // Even a negative point lookup runs the provider's durability and trigger
    // proofs in an independent transaction. Never change an operator's PRAGMAs.
    await coordinator.getGeneration({ workspaceId: 'startup-check', hash: '0'.repeat(64), generationId: namespaceId });
    const journal = openVersionedJournal({
        path: journalPath, database, namespaceId, cleanupEnabled,
        scopeId: versionedStorageScopeId({ endpoint, bucket, keyPrefix }),
    });
    const client = new S3Client({
        endpoint, region, forcePathStyle, credentials: { accessKeyId, secretAccessKey, sessionToken },
        requestChecksumCalculation: 'WHEN_REQUIRED', responseChecksumValidation: 'WHEN_REQUIRED',
        maxAttempts: 2,
    });
    const dispose = () => { client.destroy(); journal.close(); };
    try {
        journal.verify();
        const versioning = await client.send(new GetBucketVersioningCommand({ Bucket: bucket }),
            { abortSignal: AbortSignal.timeout(15_000) }).catch(() => {
                throw new Error('Unable to verify S3 bucket versioning. Check endpoint and permissions.');
            });
        if (versioning.Status !== 'Enabled') throw new Error('S3 bucket versioning must already be enabled.');
        // The provider also refreshes versioning inside every retirement.
        const store = new S3GenerationStore({ client, bucket, keyPrefix, namespaceId, enabled: true, cleanupEnabled });
        const guarded = journal.guard(coordinator);
        const removeGuards = installVersionedWriteGuards(database);
        return () => {
            try {
                const uninstall = installPairing({
                    namespaceId, cleanupEnabled, coordinator: guarded, store,
                    getRawDb: () => {
                        if (database !== getRawDb()) throw new Error('Canonical SQLite connection changed.');
                        return database;
                    },
                    uploadLifetimeSeconds: Math.min(config.urlTtlSeconds, 900), maxUploadBytes: 1024 ** 3,
                });
                return () => { uninstall(); removeGuards(); dispose(); };
            } catch (error) {
                removeGuards();
                dispose();
                throw error;
            }
        };
    } catch (error) {
        dispose();
        throw error;
    }
}

/** Integration harness entry for an already registered server provider pair. */
export async function installVersionedStorage(runtime: Runtime) {
    return (await prepareVersionedStorage(runtime))?.() ?? (() => {});
}
