import { ENV_ALIASES, parseEnvBoolean } from '../env-contract';
import type { WizardAnswers } from './types';

type KeysOfType<T> = {
    [Key in keyof WizardAnswers]-?: NonNullable<WizardAnswers[Key]> extends T ? Key : never
}[keyof WizardAnswers];
type Names = string | readonly string[];
type EnvField =
    | readonly [key: KeysOfType<string>, names: Names, kind?: undefined]
    | readonly [key: KeysOfType<boolean>, names: Names, kind: 'boolean']
    | readonly [key: KeysOfType<number>, names: Names, kind: 'number'];

// Prefill reads every provider. Derivation selects the groups for the configured stack.
const fields = {
    auth: [
        ['ssrAuthEnabled', 'SSR_AUTH_ENABLED', 'boolean'],
        ['authProvider', ENV_ALIASES.authProvider],
        // Invitations belong to the instance across authentication providers.
        ['basicAuthInviteTokenSecret', 'OR3_AUTH_INVITE_TOKEN_SECRET'],
        ['guestAccessEnabled', 'OR3_GUEST_ACCESS_ENABLED', 'boolean'],
    ],
    sync: [
        ['syncEnabled', ENV_ALIASES.syncEnabled, 'boolean'],
        ['syncProvider', 'OR3_SYNC_PROVIDER'],
    ],
    storage: [
        ['storageEnabled', ENV_ALIASES.storageEnabled, 'boolean'],
        ['storageProvider', 'NUXT_PUBLIC_STORAGE_PROVIDER'],
    ],
    branding: [
        ['or3SiteName', 'OR3_SITE_NAME'],
        ['or3DefaultTheme', 'OR3_DEFAULT_THEME'],
        ['or3LogoUrl', 'OR3_LOGO_URL'],
        ['or3FaviconUrl', 'OR3_FAVICON_URL'],
    ],
    features: [
        ['workflowsEnabled', 'OR3_WORKFLOWS_ENABLED', 'boolean'],
        ['documentsEnabled', 'OR3_DOCUMENTS_ENABLED', 'boolean'],
        ['backupEnabled', 'OR3_BACKUP_ENABLED', 'boolean'],
        ['mentionsEnabled', 'OR3_MENTIONS_ENABLED', 'boolean'],
        ['dashboardEnabled', 'OR3_DASHBOARD_ENABLED', 'boolean'],
    ],
    basicAuth: [
        ['basicAuthJwtSecret', 'OR3_BASIC_AUTH_JWT_SECRET'],
        ['basicAuthRefreshSecret', 'OR3_BASIC_AUTH_REFRESH_SECRET'],
        ['basicAuthAccessTtlSeconds', 'OR3_BASIC_AUTH_ACCESS_TTL_SECONDS', 'number'],
        ['basicAuthRefreshTtlSeconds', 'OR3_BASIC_AUTH_REFRESH_TTL_SECONDS', 'number'],
        ['basicAuthDbPath', 'OR3_BASIC_AUTH_DB_PATH'],
        ['basicAuthBootstrapEmail', 'OR3_BASIC_AUTH_BOOTSTRAP_EMAIL'],
        ['basicAuthBootstrapPassword', 'OR3_BASIC_AUTH_BOOTSTRAP_PASSWORD'],
    ],
    clerk: [
        ['clerkPublishableKey', 'NUXT_PUBLIC_CLERK_PUBLISHABLE_KEY'],
        ['clerkSecretKey', 'NUXT_CLERK_SECRET_KEY'],
    ],
    postgresql: [
        ['postgresDatabaseUrl', 'OR3_POSTGRES_DATABASE_URL'],
        ['postgresConnection', 'OR3_POSTGRES_CONNECTION'],
    ],
    supabaseAuth: [
        ['supabaseOAuthProviders', 'OR3_SUPABASE_OAUTH_PROVIDERS'],
        ['supabaseConnection', 'OR3_SUPABASE_CONNECTION'],
        ['supabaseUrl', 'OR3_SUPABASE_URL'],
        ['supabaseAnonKey', 'OR3_SUPABASE_ANON_KEY'],
    ],
    supabaseStorage: [
        ['supabaseStorageTransfers', 'OR3_SUPABASE_STORAGE_TRANSFERS'],
        ['supabaseConnection', 'OR3_SUPABASE_CONNECTION'],
        ['supabaseUrl', 'OR3_SUPABASE_URL'],
        ['supabaseServiceRoleKey', 'OR3_SUPABASE_SERVICE_ROLE_KEY'],
        ['supabaseBucket', 'OR3_SUPABASE_BUCKET'],
    ],
    sqliteDriver: [['sqliteDriver', 'OR3_SQLITE_DRIVER']],
    sqliteLocal: [
        ['sqliteDbPath', 'OR3_SQLITE_DB_PATH'],
        ['sqlitePragmaJournalMode', 'OR3_SQLITE_PRAGMA_JOURNAL_MODE'],
        ['sqlitePragmaSynchronous', 'OR3_SQLITE_PRAGMA_SYNCHRONOUS'],
        ['sqliteAllowInMemory', 'OR3_SQLITE_ALLOW_IN_MEMORY', 'boolean'],
        ['sqliteStrict', 'OR3_SQLITE_STRICT', 'boolean'],
    ],
    sqliteTurso: [
        ['sqliteTursoUrl', 'OR3_SQLITE_TURSO_URL'],
        ['sqliteTursoAuthToken', 'OR3_SQLITE_TURSO_AUTH_TOKEN'],
    ],
    sqliteD1: [['sqliteD1Binding', 'OR3_SQLITE_D1_BINDING']],
    connectEnabled: [['connectEnabled', 'OR3_CONNECT_ENABLED', 'boolean']],
    connect: [
        ['connectProvider', 'OR3_CONNECT_PROVIDER'],
        ['connectRelayProvider', 'OR3_CONNECT_RELAY_PROVIDER'],
        ['connectPublicUrl', 'OR3_CONNECT_PUBLIC_URL'],
        ['connectEncryptionKey', 'OR3_CONNECT_ENCRYPTION_KEY'],
        ['connectMaxComputers', 'OR3_CONNECT_MAX_COMPUTERS', 'number'],
    ],
    cloudflare: [
        ['connectCloudflareAccountId', 'OR3_CONNECT_CLOUDFLARE_ACCOUNT_ID'],
        ['connectCloudflareZoneId', 'OR3_CONNECT_CLOUDFLARE_ZONE_ID'],
        ['connectCloudflareApiToken', 'OR3_CONNECT_CLOUDFLARE_API_TOKEN'],
        ['connectCloudflareValidationAttestation', 'OR3_CONNECT_CLOUDFLARE_VALIDATION_ATTESTATION'],
        ['connectHostnameSuffix', 'OR3_CONNECT_HOSTNAME_SUFFIX'],
    ],
    convex: [
        ['convexUrl', 'VITE_CONVEX_URL'],
        ['convexSelfHostedAdminKey', 'CONVEX_SELF_HOSTED_ADMIN_KEY'],
        ['convexSelfHostedSiteUrl', 'VITE_CONVEX_SITE_URL'],
    ],
    convexBackend: [
        ['convexClerkIssuerUrl', 'CLERK_ISSUER_URL'],
        ['convexAdminJwtSecret', 'OR3_ADMIN_JWT_SECRET'],
    ],
    fs: [
        ['fsRoot', 'OR3_STORAGE_FS_ROOT'],
        ['fsTokenSecret', 'OR3_STORAGE_FS_TOKEN_SECRET'],
        ['fsUrlTtlSeconds', 'OR3_STORAGE_FS_URL_TTL_SECONDS', 'number'],
    ],
    s3: [
        ['s3Endpoint', 'OR3_STORAGE_S3_ENDPOINT'],
        ['s3Region', 'OR3_STORAGE_S3_REGION'],
        ['s3Bucket', 'OR3_STORAGE_S3_BUCKET'],
        ['s3AccessKeyId', 'OR3_STORAGE_S3_ACCESS_KEY_ID'],
        ['s3SecretAccessKey', 'OR3_STORAGE_S3_SECRET_ACCESS_KEY'],
        ['s3SessionToken', 'OR3_STORAGE_S3_SESSION_TOKEN'],
        ['s3ForcePathStyle', 'OR3_STORAGE_S3_FORCE_PATH_STYLE', 'boolean'],
        ['s3KeyPrefix', 'OR3_STORAGE_S3_KEY_PREFIX'],
        ['s3UrlTtlSeconds', 'OR3_STORAGE_S3_URL_TTL_SECONDS', 'number'],
        ['s3RequireChecksum', 'OR3_STORAGE_S3_REQUIRE_CHECKSUM', 'boolean'],
    ],
    openRouter: [
        ['openrouterInstanceApiKey', 'OPENROUTER_API_KEY'],
        ['openrouterAllowUserOverride', 'OR3_OPENROUTER_ALLOW_USER_OVERRIDE', 'boolean'],
        ['openrouterRequireUserKey', 'OR3_OPENROUTER_REQUIRE_USER_KEY', 'boolean'],
    ],
    limits: [
        ['limitsEnabled', 'OR3_LIMITS_ENABLED', 'boolean'],
        ['requestsPerMinute', 'OR3_REQUESTS_PER_MINUTE', 'number'],
        ['maxConversations', 'OR3_MAX_CONVERSATIONS', 'number'],
        ['maxMessagesPerDay', 'OR3_MAX_MESSAGES_PER_DAY', 'number'],
        ['limitsStorageProvider', 'OR3_LIMITS_STORAGE_PROVIDER'],
    ],
    security: [
        ['forceHttps', 'OR3_FORCE_HTTPS', 'boolean'],
        ['strictConfig', 'OR3_STRICT_CONFIG', 'boolean'],
        ['trustProxy', 'OR3_TRUST_PROXY', 'boolean'],
    ],
    admin: [
        ['adminUsername', 'OR3_ADMIN_USERNAME'],
        ['adminPassword', 'OR3_ADMIN_PASSWORD'],
    ],
} as const satisfies Record<string, readonly EnvField[]>;

function normalizeEnvValue(value: string | undefined): string | undefined {
    if (value === undefined) return undefined;
    const trimmed = value.trim();
    if (!trimmed) return '';

    if (
        (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
        (trimmed.startsWith("'") && trimmed.endsWith("'"))
    ) {
        return trimmed
            .slice(1, -1)
            .replace(/\\"/g, '"')
            .replace(/\\'/g, "'")
            .replace(/\\n/g, '\n');
    }

    return trimmed;
}

function readEnvString(
    envMap: Record<string, string>,
    names: Names
): string | undefined {
    for (const key of typeof names === 'string' ? [names] : names) {
        const normalized = normalizeEnvValue(envMap[key]);
        if (normalized !== undefined) {
            return normalized;
        }
    }
    return undefined;
}

function readGroup(
    env: Record<string, string>,
    mapped: Partial<WizardAnswers>,
    entries: readonly EnvField[]
) {
    for (const [key, names, kind] of entries) {
        const raw = readEnvString(env, names);
        if (raw === undefined) continue;
        if (kind === 'boolean') {
            const value = parseEnvBoolean(raw);
            if (value !== undefined) mapped[key] = value;
        } else if (kind === 'number') {
            const value = Number(raw);
            if (raw !== '' && Number.isFinite(value)) mapped[key] = value;
        } else if (key === 'postgresConnection' || key === 'supabaseConnection' || key === 'supabaseStorageTransfers') {
            // Match runtime defaults without accepting unknown nonempty modes.
            Object.assign(mapped, { [key]: raw.trim() || (key === 'supabaseStorageTransfers' ? 'standard' : 'local') });
        } else {
            // String selections can come from external providers as well as the built-in catalog.
            Object.assign(mapped, { [key]: raw });
        }
    }
}

export function writeWizardEnvGroup(
    env: Record<string, string>,
    group: keyof typeof fields,
    answers: WizardAnswers,
    overrides?: Partial<WizardAnswers>
): void {
    // Saved or imported answers may not have every field in the current catalog.
    const source: Partial<WizardAnswers> = overrides ? { ...answers, ...overrides } : answers;
    for (const [key, names, kind] of fields[group] as readonly EnvField[]) {
        let value: string | undefined;
        if (kind === 'boolean') {
            const raw = source[key];
            if (raw !== undefined) value = raw ? 'true' : 'false';
        } else if (kind === 'number') {
            const raw = source[key];
            if (raw !== undefined && !Number.isNaN(raw)) value = String(raw);
        } else {
            value = source[key];
        }
        if (value === undefined || value === '') continue;
        for (const name of typeof names === 'string' ? [names] : names) env[name] = value;
    }
}

/** Maps existing environment settings to wizard answers, honoring alias precedence. */
export function mapEnvToWizardAnswers(env: Record<string, string>): Partial<WizardAnswers> {
    const mapped: Partial<WizardAnswers> = {};
    const { security, admin, ...providersAndSettings } = fields;
    for (const group of Object.values(providersAndSettings)) readGroup(env, mapped, group);
    const origins = readEnvString(env, 'OR3_ALLOWED_ORIGINS');
    if (origins !== undefined) {
        mapped.allowedOrigins = origins.split(',').map(value => value.trim()).filter(Boolean);
    }
    readGroup(env, mapped, security);
    const header = readEnvString(env, 'OR3_FORWARDED_FOR_HEADER');
    if (header === 'x-forwarded-for' || header === 'x-real-ip') mapped.forwardedForHeader = header;
    readGroup(env, mapped, admin);
    return mapped;
}
