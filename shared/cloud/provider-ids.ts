export const AUTH_PROVIDER_IDS = {
    clerk: 'clerk',
    basicAuth: 'basic-auth',
    supabase: 'supabase',
    custom: 'custom',
} as const;

export const SYNC_PROVIDER_IDS = {
    convex: 'convex',
    sqlite: 'sqlite',
    firebase: 'firebase',
    postgresql: 'postgresql',
    custom: 'custom',
} as const;

export const STORAGE_PROVIDER_IDS = {
    convex: 'convex',
    fs: 'fs',
    s3: 's3',
    supabase: 'supabase',
    custom: 'custom',
} as const;

export const LIMITS_PROVIDER_IDS = {
    memory: 'memory',
    convex: 'convex',
    redis: 'redis',
    postgres: 'postgres',
    postgresql: 'postgresql',
} as const;

export const BACKGROUND_PROVIDER_IDS = {
    postgresql: 'postgresql',
    memory: 'memory',
    convex: 'convex',
    sqlite: 'sqlite',
    redis: 'redis',
} as const;

export const AUTH_PROVIDER_ID_LIST = [
    AUTH_PROVIDER_IDS.clerk,
    AUTH_PROVIDER_IDS.basicAuth,
    AUTH_PROVIDER_IDS.supabase,
    AUTH_PROVIDER_IDS.custom,
] as const;

export const SYNC_PROVIDER_ID_LIST = [
    SYNC_PROVIDER_IDS.convex,
    SYNC_PROVIDER_IDS.sqlite,
    SYNC_PROVIDER_IDS.firebase,
    SYNC_PROVIDER_IDS.postgresql,
    SYNC_PROVIDER_IDS.custom,
] as const;

export const STORAGE_PROVIDER_ID_LIST = [
    STORAGE_PROVIDER_IDS.convex,
    STORAGE_PROVIDER_IDS.fs,
    STORAGE_PROVIDER_IDS.s3,
    STORAGE_PROVIDER_IDS.supabase,
    STORAGE_PROVIDER_IDS.custom,
] as const;

export const LIMITS_PROVIDER_ID_LIST = [
    LIMITS_PROVIDER_IDS.memory,
    LIMITS_PROVIDER_IDS.convex,
    LIMITS_PROVIDER_IDS.redis,
    LIMITS_PROVIDER_IDS.postgres,
    LIMITS_PROVIDER_IDS.postgresql,
] as const;

export const BACKGROUND_PROVIDER_ID_LIST = [
    BACKGROUND_PROVIDER_IDS.memory,
    BACKGROUND_PROVIDER_IDS.convex,
    BACKGROUND_PROVIDER_IDS.sqlite,
    BACKGROUND_PROVIDER_IDS.redis,
    BACKGROUND_PROVIDER_IDS.postgresql,
] as const;

export type AuthProviderId = string;
export type SyncProviderId = string;
export type StorageProviderId = string;
export type LimitsProviderId = string;
export type BackgroundProviderId = string;

export const DEFAULT_AUTH_PROVIDER_ID = AUTH_PROVIDER_IDS.clerk;
export const DEFAULT_SYNC_PROVIDER_ID = SYNC_PROVIDER_IDS.convex;
export const DEFAULT_STORAGE_PROVIDER_ID = STORAGE_PROVIDER_IDS.convex;
export const DEFAULT_LIMITS_PROVIDER_ID = LIMITS_PROVIDER_IDS.memory;
export const DEFAULT_BACKGROUND_PROVIDER_ID = BACKGROUND_PROVIDER_IDS.memory;

export const CONVEX_PROVIDER_ID = SYNC_PROVIDER_IDS.convex;
export const CONVEX_STORAGE_PROVIDER_ID = STORAGE_PROVIDER_IDS.convex;
export const CONVEX_GATEWAY_PROVIDER_ID = 'convex-gateway';
export const CLERK_PROVIDER_ID = AUTH_PROVIDER_IDS.clerk;
export const CONVEX_JWT_TEMPLATE = 'convex';
