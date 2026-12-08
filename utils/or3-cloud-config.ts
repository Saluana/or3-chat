import { z } from 'zod';
import type {
    Or3CloudConfig,
    Or3CloudConfigOptions,
} from '../types/or3-cloud-config';
import {
    CLERK_PROVIDER_ID,
    CONVEX_PROVIDER_ID,
    DEFAULT_AUTH_PROVIDER_ID,
    DEFAULT_BACKGROUND_PROVIDER_ID,
    DEFAULT_LIMITS_PROVIDER_ID,
    DEFAULT_STORAGE_PROVIDER_ID,
    DEFAULT_SYNC_PROVIDER_ID,
    LIMITS_PROVIDER_IDS,
} from '../shared/cloud/provider-ids';
import {
    DEFAULT_REQUESTS_PER_MINUTE,
    DEFAULT_MAX_CONVERSATIONS,
    DEFAULT_MAX_MESSAGES_PER_DAY,
    DEFAULT_ADMIN_BASE_PATH,
    DEFAULT_REBUILD_COMMAND,
    DEFAULT_EXTENSION_MAX_ZIP_BYTES,
    DEFAULT_EXTENSION_MAX_FILES,
    DEFAULT_EXTENSION_MAX_TOTAL_BYTES,
    DEFAULT_JWT_EXPIRY,
    DEFAULT_BACKGROUND_MAX_JOBS,
    DEFAULT_BACKGROUND_JOB_TIMEOUT_SECONDS,
    DEFAULT_BACKGROUND_MAX_JOBS_PER_USER,
    DEFAULT_OPENROUTER_BASE_URL,
    DEFAULT_STORAGE_ALLOWED_MIME_TYPES,
    DEFAULT_STORAGE_GC_RETENTION_SECONDS,
    DEFAULT_STORAGE_GC_COOLDOWN_MS,
    DEFAULT_WEBHOOKS_MAX_PER_USER,
    DEFAULT_WEBHOOKS_ADMIN_MAX,
    DEFAULT_WEBHOOKS_RATE_LIMIT_PER_MINUTE,
    DEFAULT_WEBHOOKS_DELIVERY_TIMEOUT_MS,
    DEFAULT_WEBHOOKS_BLOCK_PRIVATE_IPS,
    DEFAULT_WEBHOOKS_MAX_RETRY_HOURS,
    DEFAULT_WEBHOOKS_LOG_RETENTION_HOURS,
} from '../shared/config/constants';

const DEFAULT_OR3_CLOUD_CONFIG: Or3CloudConfig = {
    auth: {
        enabled: false,
        provider: DEFAULT_AUTH_PROVIDER_ID,
        guestAccessEnabled: false,
        autoProvision: true,
        registrationMode: undefined,
        sessionProvisioningFailure: 'throw',
        lockPage: {
            enabled: false,
            adapter: 'default',
        },
        clerk: {
            publishableKey: undefined,
            secretKey: undefined,
        },
    },
    sync: {
        enabled: false,
        provider: DEFAULT_SYNC_PROVIDER_ID,
        convex: {
            url: undefined,
            adminKey: undefined,
        },
    },
    storage: {
        enabled: false,
        provider: DEFAULT_STORAGE_PROVIDER_ID,
        allowedMimeTypes: [...DEFAULT_STORAGE_ALLOWED_MIME_TYPES],
        allowAnyFileType: true,
        workspaceQuotaBytes: undefined,
        gcRetentionSeconds: DEFAULT_STORAGE_GC_RETENTION_SECONDS,
        gcCooldownMs: DEFAULT_STORAGE_GC_COOLDOWN_MS,
    },
    services: {
        llm: {
            openRouter: {
                instanceApiKey: undefined,
                allowUserOverride: true,
                requireUserKey: false,
                baseUrl: DEFAULT_OPENROUTER_BASE_URL,
            },
        },
    },
    limits: {
        enabled: true,
        requestsPerMinute: DEFAULT_REQUESTS_PER_MINUTE,
        maxConversations: DEFAULT_MAX_CONVERSATIONS,
        maxMessagesPerDay: DEFAULT_MAX_MESSAGES_PER_DAY,
        storageProvider: DEFAULT_LIMITS_PROVIDER_ID,
        operationRateLimits: {},
    },
    security: {
        allowedOrigins: [],
        forceHttps: process.env.NODE_ENV === 'production',
        proxy: {
            trustProxy: false,
            forwardedForHeader: 'x-forwarded-for',
            forwardedHostHeader: 'x-forwarded-host',
        },
    },
    admin: {
        basePath: DEFAULT_ADMIN_BASE_PATH,
        allowedHosts: [],
        allowRestart: false,
        allowRebuild: false,
        disableNonCorePlugins: false,
        pluginRuntimeShadowEnabled: true,
        pluginRuntimeLoaderEnabled: true,
        pluginRuntimeV2Enabled: true,
        pluginRuntimeV2WorkspaceIds: [],
        pluginContributionV2Surfaces: [],
        hookEngineV2Enabled: false,
        pluginModuleLoaderV2Enabled: false,
        pluginModuleLoaderV2WorkspaceIds: [],
        pluginIsolationEnabled: false,
        pluginZipInstallEnabled: true,
        pluginRouteDispatcherEnabled: true,
        rebuildCommand: DEFAULT_REBUILD_COMMAND,
        extensionMaxZipBytes: DEFAULT_EXTENSION_MAX_ZIP_BYTES,
        extensionMaxFiles: DEFAULT_EXTENSION_MAX_FILES,
        extensionMaxTotalBytes: DEFAULT_EXTENSION_MAX_TOTAL_BYTES,
        extensionAllowedExtensions: [
            '.js',
            '.mjs',
            '.cjs',
            '.ts',
            '.tsx',
            '.vue',
            '.json',
            '.css',
            '.scss',
            '.sass',
            '.less',
            '.md',
            '.txt',
            '.svg',
            '.png',
            '.jpg',
            '.jpeg',
            '.gif',
            '.webp',
            '.ico',
            '.ttf',
            '.otf',
            '.woff',
            '.woff2',
            '.map',
        ],
        auth: {
            username: undefined,
            password: undefined,
            jwtSecret: undefined,
            jwtExpiry: DEFAULT_JWT_EXPIRY,
            deletedWorkspaceRetentionDays: undefined,
        },
    },
    backgroundStreaming: {
        enabled: false,
        storageProvider: DEFAULT_BACKGROUND_PROVIDER_ID,
        maxConcurrentJobs: DEFAULT_BACKGROUND_MAX_JOBS,
        maxConcurrentJobsPerUser: DEFAULT_BACKGROUND_MAX_JOBS_PER_USER,
        maxConcurrentJobsPerWorkspace: 10,
        jobTimeoutSeconds: DEFAULT_BACKGROUND_JOB_TIMEOUT_SECONDS,
    },
    webhooks: {
        enabled: false,
        maxPerUser: DEFAULT_WEBHOOKS_MAX_PER_USER,
        adminMax: DEFAULT_WEBHOOKS_ADMIN_MAX,
        rateLimitPerMinute: DEFAULT_WEBHOOKS_RATE_LIMIT_PER_MINUTE,
        deliveryTimeoutMs: DEFAULT_WEBHOOKS_DELIVERY_TIMEOUT_MS,
        blockPrivateIps: DEFAULT_WEBHOOKS_BLOCK_PRIVATE_IPS,
        encryptionKey: undefined,
        maxRetryHours: DEFAULT_WEBHOOKS_MAX_RETRY_HOURS,
        logRetentionHours: DEFAULT_WEBHOOKS_LOG_RETENTION_HOURS,
    },
};

const cloudConfigSchema = z.looseObject({
    auth: z.object({
        enabled: z.boolean(),
        provider: z.string().min(1),
        guestAccessEnabled: z.boolean().optional(),
        autoProvision: z.boolean().optional(),
        registrationMode: z
            .enum(['open', 'invite_only', 'disabled'])
            .optional(),
        sessionProvisioningFailure: z
            .enum(['throw', 'unauthenticated', 'service-unavailable'])
            .optional(),
        lockPage: z
            .object({
                enabled: z.boolean().optional(),
                adapter: z.string().min(1).optional(),
            })
            .optional(),
        clerk: z
            .object({
                publishableKey: z.string().optional(),
                secretKey: z.string().optional(),
            })
            .optional(),
    }),
    sync: z.object({
        enabled: z.boolean(),
        provider: z.string().min(1),
        convex: z
            .object({
                url: z.string().optional(),
                adminKey: z.string().optional(),
            })
            .optional(),
    }),
    storage: z.object({
        enabled: z.boolean(),
        provider: z.string().min(1),
        allowedMimeTypes: z.array(z.string().min(1)).optional(),
        allowAnyFileType: z.boolean().optional(),
        workspaceQuotaBytes: z.number().int().positive().optional(),
        gcRetentionSeconds: z.number().int().min(0).optional(),
        gcCooldownMs: z.number().int().min(0).optional(),
    }),
    services: z
        .object({
            llm: z
                .object({
                    openRouter: z
                        .object({
                            instanceApiKey: z.string().optional(),
                            allowUserOverride: z.boolean().optional(),
                            requireUserKey: z.boolean().optional(),
                            baseUrl: z.string().url().optional(),
                        })
                        .optional(),
                })
                .optional(),
        })
        .optional()
        .default({}),
    limits: z
        .object({
            enabled: z.boolean().optional(),
            requestsPerMinute: z.number().int().min(1).optional(),
            maxConversations: z.number().int().min(0).optional(),
            maxMessagesPerDay: z.number().int().min(0).optional(),
            storageProvider: z.string().min(1).optional(),
            operationRateLimits: z
                .record(
                    z.string(),
                    z.object({
                        windowMs: z.number().int().min(1).optional(),
                        maxRequests: z.number().int().min(1).optional(),
                    }),
                )
                .optional(),
        })
        .optional(),
    security: z
        .object({
            allowedOrigins: z.array(z.string()).optional(),
            forceHttps: z.boolean().optional(),
            proxy: z
                .object({
                    trustProxy: z.boolean().optional(),
                    forwardedForHeader: z
                        .enum(['x-forwarded-for', 'x-real-ip'])
                        .optional(),
                    forwardedHostHeader: z
                        .enum(['x-forwarded-host'])
                        .optional(),
                })
                .optional(),
        })
        .optional(),
    admin: z
        .object({
            basePath: z.string().optional(),
            allowedHosts: z.array(z.string()).optional(),
            allowRestart: z.boolean().optional(),
            allowRebuild: z.boolean().optional(),
            disableNonCorePlugins: z.boolean().optional(),
            pluginRuntimeShadowEnabled: z.boolean().optional(),
            pluginRuntimeLoaderEnabled: z.boolean().optional(),
            pluginRuntimeV2Enabled: z.boolean().optional(),
            pluginRuntimeV2WorkspaceIds: z.array(z.string().min(1)).optional(),
            pluginContributionV2Surfaces: z.array(z.string().min(1)).optional(),
            hookEngineV2Enabled: z.boolean().optional(),
            pluginModuleLoaderV2Enabled: z.boolean().optional(),
            pluginModuleLoaderV2WorkspaceIds: z.array(z.string().min(1)).optional(),
            pluginIsolationEnabled: z.boolean().optional(),
            pluginZipInstallEnabled: z.boolean().optional(),
            pluginRouteDispatcherEnabled: z.boolean().optional(),
            rebuildCommand: z.string().optional(),
            extensionMaxZipBytes: z.number().int().min(1).optional(),
            extensionMaxFiles: z.number().int().min(1).optional(),
            extensionMaxTotalBytes: z.number().int().min(1).optional(),
            extensionAllowedExtensions: z.array(z.string()).optional(),
            auth: z
                .object({
                    username: z.string().optional(),
                    password: z.string().optional(),
                    jwtSecret: z.string().optional(),
                    jwtExpiry: z.string().optional(),
                    deletedWorkspaceRetentionDays: z
                        .number()
                        .int()
                        .min(0)
                        .optional(),
                })
                .optional(),
        })
        .optional(),
    backgroundStreaming: z
        .object({
            enabled: z.boolean().optional(),
            storageProvider: z.string().min(1).optional(),
            maxConcurrentJobs: z.number().int().min(1).optional(),
            maxConcurrentJobsPerUser: z.number().int().min(1).optional(),
            maxConcurrentJobsPerWorkspace: z.number().int().min(1).optional(),
            jobTimeoutSeconds: z.number().int().min(1).optional(),
        })
        .optional(),
    webhooks: z
        .object({
            enabled: z.boolean().optional(),
            maxPerUser: z.number().int().min(1).optional(),
            adminMax: z.number().int().min(1).optional(),
            rateLimitPerMinute: z.number().int().min(1).optional(),
            deliveryTimeoutMs: z.number().int().min(1).optional(),
            blockPrivateIps: z.boolean().optional(),
            encryptionKey: z.string().min(1).optional(),
            maxRetryHours: z.number().int().min(1).optional(),
            logRetentionHours: z.number().int().min(1).optional(),
        })
        .optional(),
});

const formatConfigErrors = (errors: string[]) => {
    const heading = '[or3-cloud-config] Configuration validation failed:';
    return `${heading}\n${errors.map((err) => `- ${err}`).join('\n')}`;
};

function mergeConfig(config: Or3CloudConfig): Or3CloudConfig {
    return {
        ...DEFAULT_OR3_CLOUD_CONFIG,
        ...config,
        auth: {
            ...DEFAULT_OR3_CLOUD_CONFIG.auth,
            ...config.auth,
            lockPage: {
                enabled:
                    config.auth.lockPage?.enabled ??
                    DEFAULT_OR3_CLOUD_CONFIG.auth.lockPage?.enabled,
                adapter:
                    config.auth.lockPage?.adapter ??
                    DEFAULT_OR3_CLOUD_CONFIG.auth.lockPage?.adapter,
            },
            clerk: {
                ...DEFAULT_OR3_CLOUD_CONFIG.auth.clerk,
                ...(config.auth.clerk ?? {}),
            },
        },
        sync: {
            ...DEFAULT_OR3_CLOUD_CONFIG.sync,
            ...config.sync,
            convex: {
                ...DEFAULT_OR3_CLOUD_CONFIG.sync.convex,
                ...(config.sync.convex ?? {}),
            },
        },
        storage: {
            ...DEFAULT_OR3_CLOUD_CONFIG.storage,
            ...config.storage,
            allowedMimeTypes:
                config.storage.allowedMimeTypes ??
                DEFAULT_OR3_CLOUD_CONFIG.storage.allowedMimeTypes,
        },
        services: {
            ...DEFAULT_OR3_CLOUD_CONFIG.services,
            ...config.services,
            llm: {
                ...DEFAULT_OR3_CLOUD_CONFIG.services.llm!,
                ...(config.services.llm ?? {}),
                openRouter: {
                    ...DEFAULT_OR3_CLOUD_CONFIG.services.llm!.openRouter,
                    ...(config.services.llm?.openRouter ?? {}),
                },
            },
        },
        limits: {
            ...DEFAULT_OR3_CLOUD_CONFIG.limits,
            ...config.limits,
            operationRateLimits: {
                ...(DEFAULT_OR3_CLOUD_CONFIG.limits?.operationRateLimits ?? {}),
                ...(config.limits?.operationRateLimits ?? {}),
            },
        },
        security: {
            ...DEFAULT_OR3_CLOUD_CONFIG.security,
            ...config.security,
        },
        admin: {
            ...DEFAULT_OR3_CLOUD_CONFIG.admin,
            ...config.admin,
            auth: {
                ...DEFAULT_OR3_CLOUD_CONFIG.admin?.auth,
                ...config.admin?.auth,
            },
        },
        backgroundStreaming: {
            ...DEFAULT_OR3_CLOUD_CONFIG.backgroundStreaming,
            ...config.backgroundStreaming,
        },
        webhooks: {
            ...DEFAULT_OR3_CLOUD_CONFIG.webhooks,
            ...config.webhooks,
        },
    };
}

function validateConfig(config: Or3CloudConfig, strict: boolean): void {
    const parsed = cloudConfigSchema.safeParse(config);
    if (!parsed.success) {
        const errors = parsed.error.issues.map((issue) =>
            issue.path.length
                ? `${issue.path.join('.')}: ${issue.message}`
                : issue.message,
        );
        throw new Error(formatConfigErrors(errors));
    }

    const lockPage = config.auth.lockPage;
    const nonStrictErrors: string[] = [];
    if (
        lockPage?.adapter !== undefined &&
        lockPage.adapter.trim().length === 0
    ) {
        nonStrictErrors.push(
            'auth.lockPage.adapter must not be empty when provided.',
        );
    }

    const limitsProvider = config.limits?.storageProvider;
    if (
        limitsProvider === LIMITS_PROVIDER_IDS.redis ||
        limitsProvider === LIMITS_PROVIDER_IDS.postgres
    ) {
        nonStrictErrors.push(
            `limits.storageProvider "${limitsProvider}" is not implemented. Use "memory" or "convex".`,
        );
    }

    if (!strict) {
        if (nonStrictErrors.length > 0) {
            throw new Error(formatConfigErrors(nonStrictErrors));
        }
        return;
    }

    const errors: string[] = [...nonStrictErrors];

    if (config.auth.enabled && config.auth.provider === CLERK_PROVIDER_ID) {
        if (!config.auth.clerk?.publishableKey) {
            errors.push(
                'auth.clerk.publishableKey is required when auth is enabled.',
            );
        }
        if (!config.auth.clerk?.secretKey) {
            errors.push(
                'auth.clerk.secretKey is required when auth is enabled.',
            );
        }
    }

    if (
        config.auth.registrationMode &&
        !['open', 'invite_only', 'disabled'].includes(
            config.auth.registrationMode,
        )
    ) {
        errors.push(
            'auth.registrationMode must be one of: open, invite_only, disabled.',
        );
    }

    if ((config.auth.enabled || config.sync.enabled) && config.sync.provider === CONVEX_PROVIDER_ID) {
        if (!config.sync.convex?.url) {
            errors.push('sync.convex.url is required for the auth workspace store or sync.');
        } else {
            try {
                new URL(config.sync.convex.url);
            } catch {
                errors.push('sync.convex.url must be a valid URL.');
            }
        }
    }

    const openRouter = config.services.llm?.openRouter;
    if (
        openRouter?.requireUserKey === true &&
        openRouter.allowUserOverride === false
    ) {
        errors.push(
            'services.llm.openRouter.allowUserOverride must be true when requireUserKey is true.',
        );
    }
    if (openRouter?.allowUserOverride === false && !openRouter.instanceApiKey) {
        errors.push(
            'services.llm.openRouter.instanceApiKey is required when allowUserOverride is false.',
        );
    }

    if (errors.length > 0) {
        throw new Error(formatConfigErrors(errors));
    }
}

export function defineOr3CloudConfig(
    config: Or3CloudConfig,
    options: Or3CloudConfigOptions = {},
): Or3CloudConfig {
    const strict =
        options.strict ??
        (process.env.NODE_ENV === 'production' ||
            process.env.OR3_STRICT_CONFIG === 'true');
    const merged = mergeConfig(config);
    validateConfig(merged, strict);
    return merged;
}

export { DEFAULT_OR3_CLOUD_CONFIG };
