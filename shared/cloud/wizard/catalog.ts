/**
 * @module shared/cloud/wizard/catalog
 *
 * Purpose:
 * Defines the provider catalog, built-in presets, secret key lists,
 * wizard-owned env keys, and default answer factory. This is the
 * single source of provider metadata for the wizard engine.
 *
 * Responsibilities:
 * - Provider descriptors with fields, dependencies, and implementation status
 * - Built-in presets (`recommended` = Basic Auth + SQLite + FS;
 *   `legacy-clerk-convex` = Clerk + Convex + Convex)
 * - `SECRET_ANSWER_KEYS` list for redaction and preset exclusion
 * - `WIZARD_OWNED_ENV_KEYS` whitelist for non-destructive env merging
 * - `createDefaultAnswers()` factory for initializing sessions
 *
 * Non-responsibilities:
 * - Provider runtime registration (handled by provider packages)
 * - Validation logic (see validation.ts)
 * - Env derivation (see derive.ts)
 *
 * Constraints:
 * - The catalog is static metadata. Provider discovery is not dynamic in v1.
 * - Local provider IDs (`custom`, `memory`, `redis`, `postgres`) are excluded
 *   from module ID generation since they have no publishable package.
 *
 * @see types.ts for WizardProviderDescriptor shape
 * @see planning/or3-cloud-launch-wizard/design.md for catalog design rationale
 */
import { SUPABASE_PACKAGE } from '../provider-compatibility';
import { resolve as resolvePath } from 'pathe';
import { WIZARD_OWNED_ENV_KEYS } from '../env-contract';
import { mapEnvToWizardAnswers } from './env-fields';

import { LOCAL_PROVIDER_IDS } from '../provider-compatibility';
import type {
    WizardAnswers,
    WizardMode,
    WizardPreset,
    WizardProviderDescriptor,
} from './types';
import { detectPackageManager } from './detect-package-manager';
import { resolveEffectiveConnectProvider } from './connect-provider';
import { field } from './fields';

export { mapEnvToWizardAnswers };

/** Recommended self-hosted modes. The legacy fast mode stays readable. */
export function isRecommendedSelfHostMode(mode: WizardMode): boolean {
    return mode === 'preset-local' || mode === 'preset-local-fast';
}

/** Absolute default for filesystem storage under the instance directory. */
export function defaultFsRoot(instanceDir: string): string {
    return resolvePath(instanceDir, '.data', 'or3-storage');
}

/**
 * Answer keys that contain secrets.
 * Used by `sanitizeAnswersForSession()` to strip secrets before persistence,
 * and by `savePreset()` to exclude secrets from stored presets.
 */
export const SECRET_ANSWER_KEYS: Array<keyof WizardAnswers> = [
    'basicAuthJwtSecret',
    'basicAuthRefreshSecret',
    'basicAuthInviteTokenSecret',
    'basicAuthBootstrapPassword',
    'clerkSecretKey',
    'postgresDatabaseUrl',
    'supabaseAnonKey',
    'supabaseServiceRoleKey',
    'openrouterInstanceApiKey',
    'convexAdminJwtSecret',
    'fsTokenSecret',
    's3AccessKeyId',
    's3SecretAccessKey',
    's3SessionToken',
    'convexSelfHostedAdminKey',
    'connectEncryptionKey',
    'connectCloudflareApiToken',
    'connectCloudflareValidationAttestation',
    'sqliteTursoAuthToken',
    'adminPassword',
];

/**
 * Provider IDs that are local/built-in and do not have a publishable
 * `or3-provider-${id}` package. These are excluded from
 * `or3.providers.generated.json` module list generation.
 */
export { LOCAL_PROVIDER_IDS };

/**
 * Complete whitelist of env var keys that the wizard is allowed to write.
 * During env file merging, only these keys are updated; all other existing
 * keys and comments in the env file are preserved.
 *
 * @see deriveWizardOwnedEnvUpdates for the merge logic
 */
export { WIZARD_OWNED_ENV_KEYS };

const supabaseSource = {
    implemented: true,
    sourceOnly: true,
    docsUrl: '/cloud/provider-supabase',
    idealUseCase: 'Local CLI projects or a dedicated server with verified TLS.',
    cons: ['Requires a source installation and separate service backups.'],
};
const localSecret = { required: true, secret: true, autoGenerate: false };
const connection = (key: 'supabaseConnection' | 'postgresConnection') =>
    field.select(key, key === 'supabaseConnection' ? 'Supabase API connection' : 'PostgreSQL connection', {
        defaultValue: 'local',
        options: [
            { label: 'Local (loopback only)', value: 'local' },
            { label: 'TLS (verified DNS name)', value: 'tls' },
        ],
    });
const projectUrl = field.text('supabaseUrl', 'Supabase API URL', {
    required: true,
    help: 'Use the CLI loopback URL or an HTTPS origin in TLS mode.',
});

/** Static selection, prompt and installation metadata for each role. */
export const providerCatalog: WizardProviderDescriptor[] = [
    {
        kind: 'auth',
        id: 'basic-auth',
        label: 'Basic Auth (Default)',
        pros: [
            'Zero external dependencies and quick local setup.',
            'Full control over auth data in your own infrastructure.',
        ],
        cons: [
            'You manage user lifecycle and credential security yourself.',
            'No built-in social login or enterprise SSO features.',
        ],
        idealUseCase: 'Self-hosted teams wanting a simple default stack.',
        implemented: true,
        docsUrl: '/cloud/provider-basic-auth',
        dependencies: [
            {
                packageName: 'or3-provider-basic-auth',
                reason: 'Password-based auth provider and UI adapter.',
            },
            {
                packageName: 'better-sqlite3',
                reason: 'Credential/session database used by basic-auth provider.',
            },
        ],
        fields: [
            field.password('basicAuthJwtSecret', 'Security key for login sessions', {
                help: 'Leave blank to auto-generate. A long random string (32+ characters) used to sign login tokens.',
                required: true,
                secret: true,
                autoGenerate: true,
                tier: 'advanced',
            }),
            field.text('basicAuthBootstrapEmail', 'Your admin email', {
                help: 'This will be the first admin account. You\'ll use it to log in after setup.',
                validate: (value) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(value ?? '').trim())
                    ? null : 'Enter a valid admin email (for example, you@example.com).',
                required: true,
                tier: 'core',
            }),
            field.password('basicAuthBootstrapPassword', 'Your admin password (leave blank to auto-generate)', {
                help: 'Leave blank and OR3 generates a strong password. After setup, save it from the browser review screen or the private .or3-initial-credentials file.',
                required: true,
                secret: true,
                autoGenerate: true,
                tier: 'advanced',
                validate: (value) => {
                    const password = String(value ?? '').trim();
                    if (!password) return null;
                    if (password.length < 12) {
                        return 'Admin password must be at least 12 characters.';
                    }
                    if (!/[A-Z]/.test(password)) {
                        return 'Password must contain at least one uppercase letter.';
                    }
                    if (!/[a-z]/.test(password)) {
                        return 'Password must contain at least one lowercase letter.';
                    }
                    if (!/[0-9]/.test(password)) {
                        return 'Password must contain at least one number.';
                    }
                    return null;
                },
            }),
            field.password('basicAuthRefreshSecret', 'Refresh key (optional, press Enter to auto-generate)', {
                help: 'Used for long-lived sessions. If left blank, one will be derived from the main key.',
                secret: true,
                tier: 'advanced',
            }),
            field.number('basicAuthAccessTtlSeconds', 'Session length in seconds (default: 900 = 15 minutes)', {
                help: 'How long before a user\'s session expires and they need to re-authenticate.',
                defaultValue: 900,
                tier: 'advanced',
            }),
            field.number('basicAuthRefreshTtlSeconds', 'Remember-me length in seconds (default: 2592000 = 30 days)', {
                help: 'How long a user stays logged in if they have a "remember me" token.',
                defaultValue: 2592000,
                tier: 'advanced',
            }),
            field.text('basicAuthDbPath', 'Where to store user accounts', {
                help: 'File path for the login database. The default location is fine for most setups.',
                defaultValue: './.data/or3-basic-auth.sqlite',
                tier: 'advanced',
            }),
        ],
    },
    {
        kind: 'auth',
        id: 'clerk',
        label: 'Clerk',
        pros: [
            'Managed auth with production-ready session handling.',
            'Strong ecosystem support for MFA, SSO, and user management.',
        ],
        cons: [
            'Requires an external SaaS dependency.',
            'More setup surface (keys, issuer, provider wiring).',
        ],
        idealUseCase: 'Teams that want managed auth and enterprise features fast.',
        implemented: true,
        docsUrl: '/cloud/provider-clerk',
        dependencies: [
            {
                packageName: 'or3-provider-clerk',
                reason: 'Clerk SSR auth provider and broker integration.',
            },
        ],
        fields: [
            field.text('clerkPublishableKey', 'Clerk Publishable Key', {
                help: 'Find this in your Clerk dashboard at clerk.com → API Keys.',
                required: true,
                tier: 'core',
            }),
            field.password('clerkSecretKey', 'Clerk Secret Key', {
                help: 'The secret key from your Clerk dashboard. Never share this publicly.',
                required: true,
                secret: true,
                tier: 'core',
            }),
        ],
    },
    {
        kind: 'sync',
        id: 'sqlite',
        label: 'SQLite (Default)',
        pros: [
            'Local durable storage with minimal operational overhead.',
            'Great performance for single-node and small-team deployments.',
        ],
        cons: [
            'Not horizontally distributed out of the box.',
            'Operational replication/backups are your responsibility.',
        ],
        idealUseCase: 'Single-instance deployments prioritizing simplicity.',
        implemented: true,
        docsUrl: '/cloud/provider-sqlite',
        dependencies: [
            {
                packageName: 'or3-provider-sqlite',
                reason: 'SQLite sync + workspace store provider.',
            },
        ],
        fields: [
            field.select('sqliteDriver', 'SQLite runtime', {
                help: 'Keep the default for a local Node database, or select Bun, Turso, or Cloudflare D1.',
                defaultValue: 'better-sqlite3',
                options: [
                    {
                        label: 'Local file (better-sqlite3, default)',
                        value: 'better-sqlite3',
                        description: 'Uses a local SQLite file with the current setup.',
                    },
                    {
                        label: 'Bun built-in SQLite',
                        value: 'bun',
                        description: 'Uses Bun\'s built-in bun:sqlite driver and a local file.',
                    },
                    {
                        label: 'Turso',
                        value: 'turso',
                        description: 'Uses a hosted Turso/libSQL database URL and auth token.',
                    },
                    {
                        label: 'Cloudflare D1',
                        value: 'd1',
                        description: 'Uses a D1 binding already configured for your Cloudflare Worker. Requires a Workers-compatible auth and storage stack.',
                    },
                ],
                tier: 'core',
            }),
            field.text('sqliteDbPath', 'Where to store synced data', {
                help: 'File path for the sync database. Default: ./.data/or3-sync.sqlite',
                required: true,
                defaultValue: './.data/or3-sync.sqlite',
                tier: 'advanced',
                visibleWhen: (answers) =>
                    (answers.sqliteDriver) === 'better-sqlite3' ||
                    answers.sqliteDriver === 'bun',
            }),
            field.text('sqliteTursoUrl', 'Turso database URL', {
                help: 'Paste the libsql:// or https:// database URL from Turso.',
                required: true,
                tier: 'core',
                visibleWhen: (answers) => answers.sqliteDriver === 'turso',
            }),
            field.password('sqliteTursoAuthToken', 'Turso auth token', {
                help: 'Create a database auth token in Turso and keep it server-side.',
                required: true,
                secret: true,
                tier: 'core',
                visibleWhen: (answers) => answers.sqliteDriver === 'turso',
            }),
            field.text('sqliteD1Binding', 'D1 binding name', {
                help: 'The D1 binding from your Wrangler configuration. DB is the usual name. OR3 Connect is not available with D1.',
                required: true,
                defaultValue: 'DB',
                tier: 'core',
                visibleWhen: (answers) => answers.sqliteDriver === 'd1',
            }),
            field.text('sqlitePragmaJournalMode', 'Journal mode (default: WAL)', {
                help: 'WAL is the recommended setting for best performance. Leave as-is unless you know what this does.',
                defaultValue: 'WAL',
                tier: 'advanced',
                visibleWhen: (answers) =>
                    (answers.sqliteDriver) === 'better-sqlite3' ||
                    answers.sqliteDriver === 'bun',
            }),
            field.text('sqlitePragmaSynchronous', 'Sync mode (default: NORMAL)', {
                help: 'NORMAL is a good balance of speed and safety. Leave as-is unless you know what this does.',
                defaultValue: 'NORMAL',
                tier: 'advanced',
                visibleWhen: (answers) =>
                    (answers.sqliteDriver) === 'better-sqlite3' ||
                    answers.sqliteDriver === 'bun',
            }),
            field.boolean('sqliteAllowInMemory', 'Allow in-memory database (testing only)', {
                help: 'Only enable this for automated tests. Data is lost when the server restarts.',
                defaultValue: false,
                tier: 'advanced',
                visibleWhen: (answers) =>
                    (answers.sqliteDriver) === 'better-sqlite3' ||
                    answers.sqliteDriver === 'bun',
            }),
            field.boolean('sqliteStrict', 'Strict mode', {
                help: 'Enforces stricter type checking in the database. Off by default.',
                defaultValue: false,
                tier: 'advanced',
                visibleWhen: (answers) =>
                    (answers.sqliteDriver) === 'better-sqlite3' ||
                    answers.sqliteDriver === 'bun',
            }),
        ],
    },
    {
        kind: 'sync',
        id: 'convex',
        label: 'Convex',
        pros: [
            'Realtime-first sync and managed backend ergonomics.',
            'Scales multi-user collaboration without local DB ops.',
        ],
        cons: [
            'Adds external platform dependency and deployment model changes.',
            'Requires Convex project/bootstrap workflow.',
        ],
        idealUseCase: 'Collaborative apps needing managed realtime sync.',
        implemented: true,
        docsUrl: '/cloud/provider-convex',
        dependencies: [
            {
                packageName: 'or3-provider-convex',
                reason: 'Convex sync gateway and workspace store provider.',
            },
            {
                packageName: 'convex',
                reason: 'Convex CLI/runtime needed for `bunx convex dev --once` and generated types.',
            },
        ],
        fields: [
            field.text('convexUrl', 'Convex URL', {
                help: 'Your Convex deployment URL. Find it in your Convex dashboard.',
                required: true,
                tier: 'core',
            }),
            field.password('convexSelfHostedAdminKey', 'Server deployment key', {
                help: 'Required for OR3 server operations. For Convex Cloud, create a deployment-scoped key with `npx convex deployment token create or3-server`; for self-hosted Convex, use the deployment admin key.',
                required: true,
                secret: true,
                tier: 'core',
            }),
            field.text('convexSelfHostedSiteUrl', 'Site URL (optional, self-hosted Convex only)', {
                help: 'Optional HTTP actions URL (example: http://provider.example.com:3211). Leave blank for Convex Cloud.',
                tier: 'advanced',
            }),
        ],
    },
    {
        kind: 'storage',
        id: 'fs',
        label: 'Filesystem (Default)',
        pros: [
            'Fast local file IO with low complexity.',
            'No extra cloud account required for development.',
        ],
        cons: [
            'Not ideal for multi-instance distributed deployments.',
            'Durability/backups depend on your host filesystem strategy.',
        ],
        idealUseCase: 'Local or single-node deployments with simple file storage.',
        implemented: true,
        docsUrl: '/cloud/provider-fs',
        dependencies: [
            {
                packageName: 'or3-provider-fs',
                reason: 'Filesystem-backed storage gateway provider.',
            },
        ],
        fields: [
            field.text('fsRoot', 'Upload folder (absolute path)', {
                help: 'Where uploaded files are saved on disk. Defaults to <project>/.data/or3-storage.',
                required: true,
                tier: 'advanced',
            }),
            field.password('fsTokenSecret', 'File access key (leave blank to auto-generate)', {
                help: 'A random string used to generate secure download links. Leave blank to auto-generate.',
                required: true,
                secret: true,
                autoGenerate: true,
                tier: 'advanced',
            }),
            field.number('fsUrlTtlSeconds', 'Download link expiry (default: 900 = 15 minutes)', {
                help: 'How long a download link stays valid before it expires.',
                defaultValue: 900,
                tier: 'advanced',
            }),
        ],
    },
    {
        kind: 'storage',
        id: 's3',
        label: 'S3 Compatible (AWS / R2 / MinIO)',
        pros: [
            'Durable object storage with broad ecosystem compatibility.',
            'Works across AWS and S3-compatible providers.',
        ],
        cons: [
            'Requires credential and bucket policy management.',
            'Latency and egress costs depend on provider/region choices.',
        ],
        idealUseCase: 'Production deployments needing scalable object storage.',
        implemented: true,
        docsUrl: '/cloud/provider-s3',
        dependencies: [
            {
                packageName: 'or3-provider-s3',
                reason: 'S3-compatible storage gateway provider (server-signed presigned URLs).',
            },
        ],
        fields: [
            field.text('s3Endpoint', 'S3 endpoint URL (optional for AWS)', {
                help: 'Required for most S3-compatible hosts (MinIO, R2, B2). Example: https://<account>.r2.cloudflarestorage.com',
                tier: 'advanced',
            }),
            field.text('s3Region', 'Region (default: us-east-1)', {
                help: 'AWS region, or a dummy region required by your S3 host. Most compat hosts accept "us-east-1".',
                defaultValue: 'us-east-1',
                required: true,
                tier: 'core',
            }),
            field.text('s3Bucket', 'Bucket name', {
                help: 'Bucket where OR3 stores blob objects. Must allow PUT/GET/HEAD with CORS from your OR3 origin.',
                required: true,
                tier: 'core',
            }),
            field.password('s3AccessKeyId', 'Access key ID', {
                help: 'Server-only credential used to sign presigned URLs. Never exposed to the browser.',
                required: true,
                secret: true,
                tier: 'core',
            }),
            field.password('s3SecretAccessKey', 'Secret access key', {
                help: 'Server-only credential used to sign presigned URLs. Never exposed to the browser.',
                required: true,
                secret: true,
                tier: 'core',
            }),
            field.password('s3SessionToken', 'Session token (optional)', {
                help: 'Only needed for temporary credentials (STS). Leave blank for long-lived access keys.',
                secret: true,
                tier: 'advanced',
            }),
            field.boolean('s3ForcePathStyle', 'Force path-style URLs (MinIO/legacy)', {
                help: 'Enable this for MinIO or hosts that do not support virtual-hosted-style buckets.',
                defaultValue: false,
                tier: 'advanced',
            }),
            field.text('s3KeyPrefix', 'Key prefix (optional)', {
                help: 'Optional prefix within the bucket. Example: or3-storage',
                tier: 'advanced',
            }),
            field.number('s3UrlTtlSeconds', 'Presigned URL TTL seconds (default: 900 = 15 minutes)', {
                help: 'How long presigned URLs stay valid. Keep this short.',
                defaultValue: 900,
                tier: 'advanced',
            }),
            field.boolean('s3RequireChecksum', 'Require checksum on upload', {
                help: 'S3 uploads require x-amz-checksum-sha256 and a signed Content-Length. The provider rejects disabling this.',
                defaultValue: true,
                tier: 'advanced',
            }),
        ],
    },
    {
        kind: 'storage',
        id: 'convex',
        label: 'Convex',
        pros: [
            'Unified backend when already using Convex for sync.',
            'Reduces provider surface area in Convex-centric stacks.',
        ],
        cons: [
            'Ties storage lifecycle to Convex setup and limits.',
            'Less portable than plain S3-compatible storage.',
        ],
        idealUseCase: 'Teams standardizing fully on Convex infrastructure.',
        implemented: true,
        docsUrl: '/cloud/provider-convex',
        dependencies: [
            {
                packageName: 'or3-provider-convex',
                reason: 'Convex storage adapter.',
            },
            {
                packageName: 'convex',
                reason: 'Convex CLI/runtime needed for `bunx convex dev --once` and generated types.',
            },
        ],
        fields: [],
    },
    {
        ...supabaseSource,
        kind: 'auth',
        id: 'supabase',
        label: 'Supabase Auth (source)',
        pros: ['Sign in with a confirmed account.'],
        dependencies: [{ packageName: SUPABASE_PACKAGE, reason: 'Supabase Auth.' }],
        fields: [
            connection('supabaseConnection'),
            projectUrl,
            field.text('supabaseOAuthProviders', 'OAuth providers (optional)', {
                help: 'Enter google, github or both, separated by a comma. Configure them in Supabase first.',
            }),
            field.password('supabaseAnonKey', 'Anonymous key', localSecret),
        ],
    },
    {
        ...supabaseSource,
        kind: 'sync',
        id: 'postgresql',
        label: 'PostgreSQL (source)',
        pros: ['Store workspaces and sync data independently of sign-in and file storage.'],
        dependencies: [{ packageName: SUPABASE_PACKAGE, reason: 'PostgreSQL workspace store and sync.' }],
        fields: [
            connection('postgresConnection'),
            field.password('postgresDatabaseUrl', 'PostgreSQL connection URL', localSecret),
        ],
    },
    {
        ...supabaseSource,
        kind: 'storage',
        id: 'supabase',
        label: 'Supabase Storage (source)',
        pros: ['Keep attachments in a private bucket.'],
        dependencies: [{ packageName: SUPABASE_PACKAGE, reason: 'Supabase Storage.' }],
        fields: [
            { ...connection('supabaseConnection'), visibleWhen: answers => answers.authProvider !== 'supabase' },
            field.select('supabaseStorageTransfers', 'File transfers', {
                defaultValue: 'standard',
                options: [
                    { label: 'Through Chat', value: 'standard' },
                    { label: 'Direct signed transfers', value: 'direct' },
                ],
            }),
            { ...projectUrl, visibleWhen: answers => answers.authProvider !== 'supabase' },
            field.password('supabaseServiceRoleKey', 'Service role key', localSecret),
            field.text('supabaseBucket', 'Private bucket name', { required: true }),
        ],
    },
];

/**
 * Returns provider descriptors filtered to a specific kind that are
 * marked as implemented. Used by the step engine to populate selection lists.
 */
export function listImplementedProviders(
    kind: WizardProviderDescriptor['kind'],
    target?: WizardAnswers['deploymentTarget'],
) {
    return providerCatalog.filter(provider => provider.kind === kind && provider.implemented &&
        !(provider.sourceOnly && target === 'docker'));
}

/**
 * Looks up a single provider descriptor by kind and ID.
 * Returns `undefined` if no matching provider exists in the catalog.
 */
export function getProviderDescriptor(kind: WizardProviderDescriptor['kind'], id: string) {
    return providerCatalog.find((provider) => provider.kind === kind && provider.id === id);
}

export function inferWizardModeFromPresetName(
    presetName?: string
): WizardMode {
    if (presetName === 'personal-local') {
        return 'personal-local';
    }
    if (presetName === 'legacy-clerk-convex' || presetName === 'clerk-convex') {
        return 'preset-clerk-convex';
    }
    if (!presetName || presetName === 'recommended') {
        return 'preset-local';
    }
    return 'custom';
}

export function isWizardMode(value: unknown): value is WizardMode {
    return (
        value === 'personal-local' ||
        value === 'preset-local' ||
        value === 'preset-local-fast' ||
        value === 'preset-clerk-convex' ||
        value === 'custom'
    );
}

export function normalizeWizardMode(
    wizardMode: unknown,
    presetName?: string
): WizardMode {
    if (isWizardMode(wizardMode)) {
        return wizardMode;
    }
    return inferWizardModeFromPresetName(presetName);
}

function applyRecommendedSelfHostDefaults(
    answers: WizardAnswers,
    wizardMode: 'preset-local' | 'preset-local-fast'
): WizardAnswers {
    return {
        ...answers,
        wizardMode,
        presetName: 'recommended',
        ssrAuthEnabled: true,
        authProvider: 'basic-auth',
        syncEnabled: true,
        syncProvider: 'sqlite',
        storageEnabled: true,
        storageProvider: 'fs',
        connectProvider: 'sqlite',
    };
}

export function applyWizardModeDefaults(
    answers: WizardAnswers,
    wizardMode: WizardMode
): WizardAnswers {
    switch (wizardMode) {
        case 'personal-local':
            return {
                ...answers,
                wizardMode: 'personal-local',
                presetName: 'personal-local',
                ssrAuthEnabled: false,
                syncEnabled: false,
                storageEnabled: false,
                connectEnabled: false,
            };
        case 'preset-local':
            return applyRecommendedSelfHostDefaults(answers, 'preset-local');
        case 'preset-local-fast':
            // Older saved sessions remain valid, but must now collect a real
            // administrator identity like the recommended path.
            return applyRecommendedSelfHostDefaults(
                answers,
                'preset-local-fast'
            );
        case 'preset-clerk-convex':
            return {
                ...answers,
                wizardMode: 'preset-clerk-convex',
                presetName: 'legacy-clerk-convex',
                ssrAuthEnabled: true,
                authProvider: 'clerk',
                syncEnabled: true,
                syncProvider: 'convex',
                storageEnabled: true,
                storageProvider: 'convex',
                connectProvider: 'convex',
            };
        case 'custom':
            return {
                ...answers,
                wizardMode: 'custom',
            };
        default: {
            const _exhaustive: never = wizardMode;
            return _exhaustive;
        }
    }
}

const ADVANCED_SECTION_KEYS = {
    base: [
        'or3LogoUrl',
        'or3FaviconUrl',
        'themeInstallMode',
        'themesToInstall',
    ],
    auth: [
        'basicAuthRefreshSecret',
        'basicAuthAccessTtlSeconds',
        'basicAuthRefreshTtlSeconds',
        'basicAuthDbPath',
    ],
    sync: [
        'sqliteDbPath',
        'sqlitePragmaJournalMode',
        'sqlitePragmaSynchronous',
        'sqliteAllowInMemory',
        'sqliteStrict',
        'convexSelfHostedSiteUrl',
    ],
    storage: [
        'fsRoot',
        'fsUrlTtlSeconds',
        's3Endpoint',
        's3SessionToken',
        's3ForcePathStyle',
        's3KeyPrefix',
        's3UrlTtlSeconds',
        's3RequireChecksum',
    ],
    cloud: [
        'openrouterAllowUserOverride',
        'openrouterRequireUserKey',
        'requestsPerMinute',
        'maxConversations',
        'maxMessagesPerDay',
        'limitsStorageProvider',
        'allowedOrigins',
        'forwardedForHeader',
        'strictConfig',
    ],
    connect: [
        'connectProvider',
        'connectRelayProvider',
        'connectMaxComputers',
        'connectCloudflareAccountId',
        'connectCloudflareZoneId',
    ],
} as const satisfies Record<
    'base' | 'auth' | 'sync' | 'storage' | 'cloud' | 'connect',
    ReadonlyArray<keyof WizardAnswers>
>;

const advancedDefaults = {
    allAdvancedEnabled: false,
    baseAdvancedEnabled: false,
    authAdvancedEnabled: false,
    syncAdvancedEnabled: false,
    storageAdvancedEnabled: false,
    cloudAdvancedEnabled: false,
    connectAdvancedEnabled: false,
};

const advancedSections = Object.keys(ADVANCED_SECTION_KEYS) as Array<keyof typeof ADVANCED_SECTION_KEYS>;

export function normalizeAdvancedToggles(answers: WizardAnswers): WizardAnswers {
    const next = { ...answers, allAdvancedEnabled: Boolean(answers.allAdvancedEnabled) };
    for (const section of advancedSections) {
        const toggle = `${section}AdvancedEnabled` as const;
        next[toggle] = next.allAdvancedEnabled || Boolean(answers[toggle]);
    }
    return next;
}

export function applySkippedAdvancedDefaults(
    answers: WizardAnswers
): WizardAnswers {
    if (answers.allAdvancedEnabled) {
        return answers;
    }

    const defaults = createDefaultAnswers({
        instanceDir: answers.instanceDir,
        envFile: answers.envFile,
        presetName: answers.presetName,
    });

    const next = { ...answers };
    for (const section of advancedSections) {
        if (answers[`${section}AdvancedEnabled`]) continue;
        for (const key of ADVANCED_SECTION_KEYS[section]) {
            (next as Record<keyof WizardAnswers, unknown>)[key] = defaults[key];
        }
    }
    if (!next.connectAdvancedEnabled) next.connectProvider = resolveEffectiveConnectProvider(next);
    return next;
}

function inferWizardModeFromProviderSelection(
    answers: Pick<
        WizardAnswers,
        | 'ssrAuthEnabled'
        | 'authProvider'
        | 'syncProvider'
        | 'storageProvider'
    >
): WizardMode {
    if (!answers.ssrAuthEnabled) {
        return 'personal-local';
    }
    if (
        answers.authProvider === 'basic-auth' &&
        answers.syncProvider === 'sqlite' &&
        answers.storageProvider === 'fs'
    ) {
        return 'preset-local';
    }

    if (
        answers.authProvider === 'clerk' &&
        answers.syncProvider === 'convex' &&
        answers.storageProvider === 'convex'
    ) {
        return 'preset-clerk-convex';
    }

    return 'custom';
}

function presetNameFromWizardMode(wizardMode: WizardMode): string | undefined {
    if (wizardMode === 'personal-local') return 'personal-local';
    if (isRecommendedSelfHostMode(wizardMode)) return 'recommended';
    if (wizardMode === 'preset-clerk-convex') return 'legacy-clerk-convex';
    return undefined;
}

/**
 * Creates a complete `WizardAnswers` object populated with sensible defaults.
 *
 * Behavior:
 * - When `presetName` is `'legacy-clerk-convex'` (or alias `'clerk-convex'`),
 *   providers default to Clerk + Convex + Convex instead of Basic Auth + SQLite + FS.
 * - All non-secret fields receive a value; secret fields remain `undefined`.
 * - `instanceDir` defaults to `process.cwd()` when not provided.
 *
 * @example
 * ```ts
 * const answers = createDefaultAnswers({ instanceDir: '/opt/or3' });
 * // answers.authProvider === 'basic-auth'
 * // answers.syncProvider === 'sqlite'
 * // answers.storageProvider === 'fs'
 * ```
 */
export function createDefaultAnswers(
    input: {
        instanceDir: string;
        envFile?: '.env' | '.env.local';
        presetName?: string;
        existingEnv?: Record<string, string>;
    } = {
        instanceDir: typeof process !== 'undefined' && typeof process.cwd === 'function' ? process.cwd() : '/',
    }
): WizardAnswers {
    const presetName = input.presetName ?? 'recommended';
    const wizardMode = inferWizardModeFromPresetName(presetName);
    const base: WizardAnswers = {
        cloudSetupEntry: false,
        targetAdvancedEnabled: false,
        instanceDir: input.instanceDir,
        envFile: input.envFile ?? '.env',
        deploymentTarget: 'local-dev',
        packageManager: detectPackageManager(),
        dockerExposure: 'private',
        publicDomain: '',
        dryRun: false,
        skipWriteBackup: false,
        presetName,
        wizardMode,
        ...advancedDefaults,
        featuresAdvancedEnabled: false,
        or3SiteName: 'OR3',
        or3DefaultTheme: 'retro',
        themeInstallMode: 'use-existing',
        themesToInstall: ['blank', 'retro'],
        workflowsEnabled: true,
        documentsEnabled: true,
        backupEnabled: true,
        mentionsEnabled: true,
        dashboardEnabled: true,
        ssrAuthEnabled: true,
        authProvider: 'basic-auth',
        guestAccessEnabled: false,
        basicAuthAccessTtlSeconds: 900,
        basicAuthRefreshTtlSeconds: 2592000,
        basicAuthDbPath: './.data/or3-basic-auth.sqlite',
        syncEnabled: true,
        syncProvider: 'sqlite',
        sqliteDriver: 'better-sqlite3',
        sqliteDbPath: './.data/or3-sync.sqlite',
        sqlitePragmaJournalMode: 'WAL',
        sqlitePragmaSynchronous: 'NORMAL',
        sqliteAllowInMemory: false,
        sqliteStrict: false,
        sqliteTursoUrl: '',
        sqliteTursoAuthToken: '',
        sqliteD1Binding: 'DB',
        connectEnabled: false,
        connectProvider: 'sqlite',
        connectRelayProvider: 'cloudflare',
        connectMaxComputers: 3,
        connectCloudflareAccountId: '',
        connectCloudflareZoneId: '',
        connectCloudflareValidationAttestation: '',
        storageEnabled: true,
        storageProvider: 'fs',
        fsRoot: defaultFsRoot(input.instanceDir),
        fsUrlTtlSeconds: 900,
        s3Endpoint: '',
        s3Region: 'us-east-1',
        s3Bucket: '',
        s3ForcePathStyle: false,
        s3KeyPrefix: '',
        s3UrlTtlSeconds: 900,
        s3RequireChecksum: true,
        openrouterAllowUserOverride: true,
        openrouterRequireUserKey: false,
        limitsEnabled: true,
        requestsPerMinute: 20,
        maxConversations: 0,
        maxMessagesPerDay: 0,
        allowedOrigins: [],
        strictConfig: false,
        trustProxy: false,
        forwardedForHeader: 'x-forwarded-for',
        adminUsername: 'admin',
    };

    const withModeDefaults = applyWizardModeDefaults(base, wizardMode);
    const envOverrides = mapEnvToWizardAnswers(input.existingEnv ?? {});
    const merged = {
        ...withModeDefaults,
        ...envOverrides,
    };

    // Connect inherits the selected workspace store, even when a different
    // advanced setting (such as the computer limit) opens that section.
    const defaults = { ...withModeDefaults, connectProvider: resolveEffectiveConnectProvider(merged) };
    merged.connectProvider = envOverrides.connectProvider || defaults.connectProvider;

    // Skipped sections reset on first normalization. Keep imported overrides
    // editable until the operator explicitly turns off the section.
    for (const section of advancedSections) {
        merged[`${section}AdvancedEnabled`] = ADVANCED_SECTION_KEYS[section].some(key => {
            const value = envOverrides[key];
            if (Array.isArray(value)) return value.length > 0;
            return value !== undefined && value !== defaults[key];
        });
    }

    const hasProviderOverride =
        envOverrides.ssrAuthEnabled !== undefined ||
        envOverrides.authProvider !== undefined ||
        envOverrides.syncProvider !== undefined ||
        envOverrides.storageProvider !== undefined;

    if (!hasProviderOverride) {
        return merged;
    }

    const inferredWizardMode = inferWizardModeFromProviderSelection(merged);
    return {
        ...merged,
        wizardMode: inferredWizardMode,
        presetName:
            presetNameFromWizardMode(inferredWizardMode) ?? merged.presetName,
    };
}

/**
 * Built-in preset: Basic Auth + SQLite + FS.
 * This is the recommended self-hosted stack for new deployments.
 */
export const recommendedPreset: WizardPreset = {
    name: 'recommended',
    createdAt: new Date(0).toISOString(),
    answers: {
        presetName: 'recommended',
        wizardMode: 'preset-local',
        ...advancedDefaults,
        authProvider: 'basic-auth',
        syncProvider: 'sqlite',
        storageProvider: 'fs',
        ssrAuthEnabled: true,
        syncEnabled: true,
        storageEnabled: true,
        connectEnabled: false,
        connectProvider: 'sqlite',
        deploymentTarget: 'local-dev',
    },
};

/**
 * Built-in preset for a private, browser-only installation.
 * It never enables accounts, remote access, sync, or server-side file storage.
 */
export const personalLocalPreset: WizardPreset = {
    name: 'personal-local',
    createdAt: new Date(0).toISOString(),
    answers: {
        presetName: 'personal-local',
        wizardMode: 'personal-local',
        ...advancedDefaults,
        ssrAuthEnabled: false,
        syncEnabled: false,
        storageEnabled: false,
        connectEnabled: false,
        deploymentTarget: 'local-dev',
    },
};

/**
 * Built-in preset: Clerk + Convex + Convex.
 * Retained for backward compatibility with existing Clerk/Convex deployments.
 */
export const legacyPreset: WizardPreset = {
    name: 'legacy-clerk-convex',
    createdAt: new Date(0).toISOString(),
    answers: {
        presetName: 'legacy-clerk-convex',
        wizardMode: 'preset-clerk-convex',
        ...advancedDefaults,
        authProvider: 'clerk',
        syncProvider: 'convex',
        storageProvider: 'convex',
        ssrAuthEnabled: true,
        syncEnabled: true,
        storageEnabled: true,
        connectEnabled: false,
        connectProvider: 'convex',
        deploymentTarget: 'local-dev',
    },
};
