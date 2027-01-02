/**
 * @module server/plugins/99.validate-providers.ts
 *
 * Purpose:
 * Strict-mode validation for provider registrations.
 */
import { readVersionedStorageMode, requireUnenrolledStorage } from '../utils/storage/versioned-runtime-config';
import { isAbsolute } from 'node:path';
import { env } from 'node:process';
import { listSecretStoreIds } from '../secrets/registry';
import { listProviderIds } from '../auth/registry';
import { listAuthWorkspaceStoreIds } from '../auth/store/registry';
import { listSyncGatewayAdapterIds } from '../sync/gateway/registry';
import { listStorageGatewayAdapterIds } from '../storage/gateway/registry';
import { listConnectStoreIds } from '../connect/store/registry';
import { listConnectRelayIds } from '../connect/relay/registry';
import { listBackgroundJobProviderIds } from '../utils/background-jobs/registry';
import { listRateLimitProviderIds } from '../utils/rate-limit/registry';
import { parseConnectMaxComputers } from '../connect/config';
import { useRuntimeConfig } from '#imports';
import { providerPackageName } from '../../shared/cloud/provider-compatibility';
import { resolveStrictMode } from '../../shared/cloud/env-contract';

function isStrictMode(): boolean {
    return resolveStrictMode({
        nodeEnv: process.env.NODE_ENV,
        strictEnv: process.env.OR3_STRICT_CONFIG,
    });
}

// Older and partial deployments can omit optional runtime sections.
function validateStorageMode(completeConfig: {
    public?: { storage?: { versionedUploads?: boolean } };
    auth?: { enabled?: boolean };
    sync?: { enabled?: boolean; provider?: string };
    storage?: { enabled?: boolean; provider?: string };
}) {
    const versioned = readVersionedStorageMode(env);
    if (Boolean(versioned) !== (completeConfig.public?.storage?.versionedUploads === true)
        || (versioned && (!completeConfig.auth?.enabled || !completeConfig.sync?.enabled
            || completeConfig.sync.provider !== 'sqlite' || !completeConfig.storage?.enabled
            || completeConfig.storage.provider !== 's3'))) {
        throw new Error('[or3-cloud-config] S3 generation storage requires an authenticated SQLite and S3 server build.');
    }
    if (!versioned && completeConfig.auth?.enabled && completeConfig.sync?.provider === 'sqlite'
        && (!completeConfig.sync.enabled || !completeConfig.storage?.enabled || completeConfig.storage.provider !== 's3')) {
        requireUnenrolledStorage(env);
    }
}

export default defineNitroPlugin(() => {
    const completeConfig = useRuntimeConfig();
    if (import.meta.prerender) return;
    validateStorageMode(completeConfig);
    const secrets = completeConfig.secrets as typeof completeConfig.secrets | undefined;
    if (secrets?.provider === 'or3-secrets') {
        const rawUid: unknown = secrets.serviceUid;
        const uid = typeof rawUid === 'number' || (typeof rawUid === 'string' && /^\d+$/.test(rawUid)) ? Number(rawUid) : NaN;
        const callerUid = process.geteuid?.();
        if (!Number.isSafeInteger(uid) || uid < 0 || uid > 4294967295
            || (env.NODE_ENV !== 'development' && (callerUid === undefined || callerUid === 0 || uid === callerUid)))
            throw new Error('[or3-cloud-config] Pin NUXT_SECRETS_SERVICE_UID to the numeric vault service UID. Run OR3 as a non-root user with a different UID in production.');
    }
    if (secrets?.provider === 'or3-secrets' && process.env.NITRO_PRESET && !['node-server', 'node', 'node-cluster'].includes(process.env.NITRO_PRESET)) throw new Error('[or3-cloud-config] The Unix secret vault requires a stateful single host. Configure a suitable replacement provider or explicitly disable secrets for server-managed-only billing.');
    if (secrets?.provider === 'or3-secrets' && (!listSecretStoreIds().includes(secrets.provider) || !secrets.namespace || !isAbsolute(secrets.socketPath) || !isAbsolute(secrets.tokenFile) || !/^[a-f0-9]{32}$/.test(secrets.vaultId))) {
        throw new Error('[or3-cloud-config] Selected secret provider is missing or invalid. Provision the single-host vault and configure NUXT_SECRETS_SOCKET_PATH, TOKEN_FILE, NAMESPACE, VAULT_ID and SERVICE_UID; or explicitly set NUXT_SECRETS_PROVIDER to an empty value for server-managed-only billing.');
    }
    if (secrets?.provider && !listSecretStoreIds().includes(secrets.provider)) throw new Error('[or3-cloud-config] Selected secret provider is not registered.');
    if (!isStrictMode()) return;

    // Optional subsystems may be absent in older or partial runtime configurations.
    const config = {
        ...completeConfig,
        backgroundJobs: completeConfig.backgroundJobs as typeof completeConfig.backgroundJobs | undefined,
        limits: completeConfig.limits as typeof completeConfig.limits | undefined,
        connect: completeConfig.connect as typeof completeConfig.connect | undefined,
    };
    const errors: string[] = [];

    if (config.auth.enabled) {
        const authProviderId = config.auth.provider;
        const authProviders = listProviderIds();
        if (!authProviders.includes(authProviderId)) {
            errors.push(
                `auth.provider "${authProviderId}" is not registered. ` +
                    `Install the provider package that registers it (e.g. ${providerPackageName(authProviderId)}).`
            );
        }
        const workspaceStores = listAuthWorkspaceStoreIds();
        if (!workspaceStores.includes(config.sync.provider)) {
            errors.push(
                `AuthWorkspaceStore for "${config.sync.provider}" is not registered. ` +
                    `Install the provider package that registers it (e.g. ${providerPackageName(config.sync.provider)}).`
            );
        }
    }

    if (config.sync.enabled) {
        const syncProviderId = config.sync.provider;
        const syncAdapters = listSyncGatewayAdapterIds();
        if (!syncAdapters.includes(syncProviderId)) {
            errors.push(
                `sync.provider "${syncProviderId}" is not registered. ` +
                    `Install the provider package that registers it (e.g. ${providerPackageName(syncProviderId)}).`
            );
        }
    }

    if (config.storage.enabled) {
        const storageProviderId = config.storage.provider;
        const storageAdapters = listStorageGatewayAdapterIds();
        if (!storageAdapters.includes(storageProviderId)) {
            errors.push(
                `storage.provider "${storageProviderId}" is not registered. ` +
                    `Install the provider package that registers it (e.g. ${providerPackageName(storageProviderId)}).`
            );
        }
    }

    if (config.backgroundJobs?.enabled) {
        const backgroundProviderId = config.backgroundJobs.storageProvider;
        if (backgroundProviderId !== 'memory' && !listBackgroundJobProviderIds().includes(backgroundProviderId)) {
            errors.push(
                `backgroundJobs.storageProvider "${backgroundProviderId}" is not registered. ` +
                    `Install the provider package that registers it (e.g. ${providerPackageName(backgroundProviderId)}).`
            );
        }
    }

    if (config.limits?.enabled) {
        const limitsProviderId = config.limits.storageProvider;
        if (
            limitsProviderId !== 'memory' &&
            !listRateLimitProviderIds().includes(limitsProviderId)
        ) {
            errors.push(
                `limits.storageProvider "${limitsProviderId}" is not registered. ` +
                    `Install the provider package that registers it or use "memory".`
            );
        }
    }

    if (config.connect?.enabled) {
        const connectProviderId = config.connect.provider;
        const connectStores = listConnectStoreIds();
        if (!connectStores.includes(connectProviderId)) {
            errors.push(
                `connect.provider "${connectProviderId}" is not registered. ` +
                    `Install a provider package with OR3 Connect support (e.g. ${providerPackageName(connectProviderId)}).`
            );
        }
        const relayProviderId = config.connect.relayProvider;
        const relayProviders = listConnectRelayIds();
        if (!relayProviders.includes(relayProviderId)) {
            errors.push(
                `connect.relayProvider "${relayProviderId}" is not registered.`
            );
        }
        const publicURL = configuredText(config.connect.publicURL).trim();
        try {
            const parsed = new URL(publicURL);
            if (
                parsed.protocol !== 'https:' ||
                parsed.username ||
                parsed.password ||
                parsed.pathname !== '/' ||
                parsed.search ||
                parsed.hash
            ) {
                throw new Error('invalid');
            }
        } catch {
            errors.push(
                'OR3_CONNECT_PUBLIC_URL must be an absolute HTTPS origin without a path, query, fragment, or embedded credentials.'
            );
        }
        if (configuredText(config.connect.encryptionKey).trim().length < 32) {
            errors.push(
                'OR3_CONNECT_ENCRYPTION_KEY must contain at least 32 characters.'
            );
        }
        try {
            parseConnectMaxComputers(config.connect.maxComputers);
        } catch (error) {
            errors.push(
                error instanceof Error
                    ? error.message
                    : 'OR3_CONNECT_MAX_COMPUTERS is invalid.'
            );
        }
        if (relayProviderId === 'cloudflare') {
            const cloudflare = config.connect.cloudflare as typeof config.connect.cloudflare | undefined;
            const accountId = configuredText(cloudflare?.accountId).trim();
            const zoneId = configuredText(cloudflare?.zoneId).trim();
            const apiToken = configuredText(cloudflare?.apiToken).trim();
            const suffix = configuredText(cloudflare?.hostnameSuffix)
                .trim()
                .toLowerCase()
                .replace(/\.$/, '');
            if (!apiToken) {
                errors.push('OR3_CONNECT_CLOUDFLARE_API_TOKEN is required.');
            }
            if (
                !suffix ||
                suffix.includes('://') ||
                suffix.includes('/') ||
                !/^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/.test(suffix)
            ) {
                errors.push(
                    'OR3_CONNECT_HOSTNAME_SUFFIX must be a valid hostname.'
                );
            }
            if ((accountId && !zoneId) || (!accountId && zoneId)) {
                errors.push(
                    'Set both OR3_CONNECT_CLOUDFLARE_ACCOUNT_ID and OR3_CONNECT_CLOUDFLARE_ZONE_ID, or leave both unset for discovery.'
                );
            }
        }
        if (
            connectProviderId === 'convex' &&
            !configuredText(config.sync.convexAdminKey).trim()
        ) {
            errors.push(
                'CONVEX_SELF_HOSTED_ADMIN_KEY is required when Convex backs OR3 Connect server operations.'
            );
        }
    }

    if (errors.length > 0) {
        throw new Error(
            `[or3-cloud-config] Provider registration validation failed:\n- ${errors.join(
                '\n- '
            )}`
        );
    }
});

function configuredText(value: unknown): string { return value == null ? '' : String(value); }
