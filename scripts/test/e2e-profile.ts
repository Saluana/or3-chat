import { join } from 'node:path';

// Launchers choose whether to inherit process.env. Never inherit it here.
export const localOnly = {
    SSR_AUTH_ENABLED: 'false', OR3_SYNC_ENABLED: 'false', OR3_CLOUD_SYNC_ENABLED: 'false',
    OR3_STORAGE_ENABLED: 'false', OR3_CLOUD_STORAGE_ENABLED: 'false', OR3_BACKGROUND_STREAMING_ENABLED: 'false',
};
export const installedProviders = { OR3_LOCAL_PROVIDERS: 'false', OR3_USE_LOCAL_PACKAGES: 'false' };
export const inviteOnly = {
    SSR_AUTH_ENABLED: 'true', AUTH_PROVIDER: 'basic-auth', OR3_AUTH_PROVIDER: 'basic-auth',
    OR3_AUTH_REGISTRATION_MODE: 'invite_only', OR3_AUTH_AUTO_PROVISION: 'false', OR3_GUEST_ACCESS_ENABLED: 'false',
};

export const fixtureSecret = () => crypto.randomUUID() + crypto.randomUUID();

export function sqliteProfile(dir: string, email: string, password: string) {
    return {
        ...inviteOnly,
        OR3_BASIC_AUTH_DB_PATH: join(dir, 'auth.sqlite'),
        OR3_BASIC_AUTH_JWT_SECRET: fixtureSecret(), OR3_BASIC_AUTH_REFRESH_SECRET: fixtureSecret(),
        OR3_BASIC_AUTH_BOOTSTRAP_EMAIL: email, OR3_BASIC_AUTH_BOOTSTRAP_PASSWORD: password,
        OR3_SYNC_ENABLED: 'true', OR3_CLOUD_SYNC_ENABLED: 'true', OR3_SYNC_PROVIDER: 'sqlite',
        OR3_SQLITE_DB_PATH: join(dir, 'sync.sqlite'), OR3_ADMIN_DATA_DIR: join(dir, 'admin'),
    };
}

export function filesystemStorage(root: string) {
    return {
        OR3_STORAGE_ENABLED: 'true', NUXT_PUBLIC_STORAGE_PROVIDER: 'fs',
        OR3_STORAGE_FS_ROOT: root, OR3_STORAGE_FS_TOKEN_SECRET: fixtureSecret(),
    };
}

export function openRouterKey(key: string) {
    return { OPENROUTER_API_KEY: key, OR3_OPENROUTER_API_KEY: key, NUXT_OPENROUTER_API_KEY: key };
}
