import { GetBucketVersioningCommand, S3Client } from '@aws-sdk/client-s3';
import { validateS3StorageConfig } from '~~/node_modules/or3-provider-s3/dist/runtime/server/storage/s3-config.js';
import { S3GenerationStore } from '~~/node_modules/or3-provider-s3/dist/runtime/server/storage/s3-generations.js';
import { createS3GenerationGateway } from '~~/node_modules/or3-provider-s3/dist/runtime/server/storage/s3-generation-gateway.js';
import { getRawDb, getSqliteDriver, initializeSqliteDb } from '~~/node_modules/or3-provider-sqlite/dist/runtime/server/db/kysely.js';
import { runMigrations } from '~~/node_modules/or3-provider-sqlite/dist/runtime/server/db/migrate.js';
import { SqliteExternalStorageGenerationUploadCoordinator } from '~~/node_modules/or3-provider-sqlite/dist/runtime/server/storage/sqlite-generation-upload-coordinator.js';
import { SqliteSyncGatewayAdapter } from '~~/node_modules/or3-provider-sqlite/dist/runtime/server/sync/sqlite-sync-gateway-adapter.js';
import type { StorageGatewayAdapter } from '../../../../server/storage/gateway/types';
import type { SyncGatewayAdapter } from '../../../../server/sync/gateway/types';
import { getActiveSyncGatewayAdapter, registerSyncGatewayPairing } from '../../../../server/sync/gateway/registry';
import { getActiveStorageGatewayAdapter, registerStorageGatewayPairing } from '../../../../server/storage/gateway/registry';
import { readVersionedStorageMode, requireUnenrolledStorage, versionedStorageScopeId } from '../../../../server/utils/storage/versioned-runtime-config';
import { guardedPush, installVersionedWriteGuards } from '../../../../server/utils/storage/versioned-runtime-guards';
import { hasAccountTable, deletionDigest } from '../../../../server/utils/account-deletion/journal';
import { embeddedInventory } from '../../../../server/secrets/registry';
import { registerWebhookStore } from '../../../../server/utils/webhooks/store/registry';
import { durableWebhookStore } from '../../../../server/utils/account-deletion/webhooks';
import { installDurableConnectionStore } from '../../../../server/utils/plugins/connections/store/sqlite-closure';
import { openVersionedJournal } from '../../../../server/utils/storage/versioned-journal';
import { createVersionedStorageAdapter } from '../../../../server/utils/storage/versioned-adapter';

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

function vaultBinding(vault?: Partial<Runtime['secrets']>) {
    if (vault?.provider === 'embedded') {
        const inventory = embeddedInventory();
        if (!inventory) throw new Error('Missing embedded credential inventory.');
        return deletionDigest(JSON.stringify(['embedded', vault.namespace, inventory.databaseId]));
    }
    return deletionDigest(JSON.stringify([vault?.provider ?? '', vault?.namespace,
        vault?.vaultId, process.env.OR3_ACCOUNT_DELETION_VAULT_CATALOG_PATH]));
}

function installPairing(deps: Prepared) {
    const original = getActiveSyncGatewayAdapter();
    // A locally substituted provider may have its own DB singleton. Never
    // coordinate a different connection from the one used by canonical sync.
    if (!(original instanceof SqliteSyncGatewayAdapter) || original.id !== 'sqlite' ||
        typeof original.queryCanonicalStorage !== 'function' || original.storageGenerationCoordinator) {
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
    let accountJournal: ReturnType<typeof openVersionedJournal> | undefined;
    const dispose = () => { client.destroy(); accountJournal?.close(); journal.close(); };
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
        const accepting = process.env.OR3_ACCOUNT_DELETION_ENABLED === 'true';
        const enrolled = accepting || hasAccountTable(database);
        const account = enrolled ? await import('./account-deletion-runtime') : null;
        if (account) {
            // This guard is deliberately inaccessible to ordinary admin or
            // scheduled cleanup. Only confirmed, fenced account jobs use it.
            accountJournal = openVersionedJournal({
                path: journalPath, database, namespaceId, cleanupEnabled: true,
                scopeId: versionedStorageScopeId({ endpoint, bucket, keyPrefix }),
            });
        }
        const removeGuards = installVersionedWriteGuards(database);
        const deps: Prepared = {
            namespaceId, cleanupEnabled, coordinator: guarded, store,
            getRawDb: () => {
                if (database !== getRawDb()) throw new Error('Canonical SQLite connection changed.');
                return database;
            },
            uploadLifetimeSeconds: Math.min(config.urlTtlSeconds, 900), maxUploadBytes: 1024 ** 3,
        };
        return () => {
            let uninstall: (() => void) | undefined;
            try {
                uninstall = installPairing(deps);
                // Provider defaults would silently lower synchronous to NORMAL
                // on lazy initialization, including deployments with intake off.
                registerWebhookStore({ id: 'sqlite', order: 100, create: () => durableWebhookStore(deps.getRawDb()) });
                installDurableConnectionStore(database);
                const finish = () => { uninstall?.(); removeGuards(); dispose(); };
                if (!account || !accountJournal) return finish;
                const sync = getActiveSyncGatewayAdapter();
                const legacy = getActiveStorageGatewayAdapter();
                if (!sync || !legacy || sync.id !== 'sqlite' || legacy.id !== 's3') throw new Error('Missing enrolled storage.');
                const privateDeps = {
                    ...deps, coordinator: accountJournal.guard(coordinator), cleanupEnabled: true,
                    store: new S3GenerationStore({ client, bucket, keyPrefix, namespaceId, enabled: true, cleanupEnabled: true }),
                };
                const gateway = createS3GenerationGateway({
                    enabled: true, cleanupEnabled: true,
                    resolve: () => ({ ...privateDeps, sync, syncProviderId: sync.id }),
                });
                const stop = account.installAccountDeletion({
                    getDb: deps.getRawDb, journal: accountJournal.accounts,
                    providerId: runtime.auth.provider, accepting, keyPrefix, bucket, client,
                    deps: { ...privateDeps, sync, gateway, legacy },
                    billingEnabled: runtime.public.hostedBillingEnabled === true,
                    vaultBinding: vaultBinding(runtime.secrets),
                });
                return async () => { try { await stop(); } finally { finish(); } };
            } catch (error) {
                uninstall?.();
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
