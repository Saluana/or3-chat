// Run from the isolated build source after saving the bundled static client.
// No operator .env, credentials, extensions or development settings are inherited.
import { execFileSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const resources = resolve(process.argv[2]);
const desktop = fileURLToPath(new URL('.', import.meta.url));
const destination = join(resources, 'local-server');
const directory = process.env.OR3_MAC_REMOTE_ORIGIN ?? process.env.OR3_REMOTE_ACCESS_ORIGIN;
if (directory && !['https://or3.chat', 'https://staging.or3.chat'].includes(directory)) throw Error('Expected the OR3 Cloud or staging directory.');
if (existsSync(destination) || existsSync('.env') || existsSync('.env.production'))
    throw Error('Use an isolated OR3 build source and a fresh Resources directory.');
const data = mkdtempSync(join(tmpdir(), 'or3-mac-ssr-'));
try {
    mkdirSync(join(data, 'storage'));
    execFileSync('npm', ['run', 'build'], {
        stdio: 'inherit',
        env: {
            PATH: process.env.PATH, HOME: process.env.HOME, TMPDIR: tmpdir(),
            NUXT_TELEMETRY_DISABLED: '1', NODE_OPTIONS: '--max-old-space-size=6144',
            OR3_MAC_SERVER_BUILD: 'true', OR3_LOCAL_PROVIDERS: 'false', OR3_USE_LOCAL_PACKAGES: 'false',
            SSR_AUTH_ENABLED: 'true', AUTH_PROVIDER: 'basic-auth', OR3_AUTH_PROVIDER: 'basic-auth',
            OR3_GUEST_ACCESS_ENABLED: 'false', OR3_AUTH_REGISTRATION_MODE: 'invite_only', OR3_AUTH_AUTO_PROVISION: 'false',
            OR3_SYNC_ENABLED: 'true', OR3_SYNC_PROVIDER: 'sqlite', OR3_SQLITE_DRIVER: 'better-sqlite3',
            OR3_STORAGE_ENABLED: 'true', OR3_STORAGE_PROVIDER: 'fs', NUXT_PUBLIC_STORAGE_PROVIDER: 'fs',
            OR3_BASIC_AUTH_DB_PATH: join(data, 'auth.sqlite'), OR3_SQLITE_DB_PATH: join(data, 'sync.sqlite'),
            OR3_STORAGE_FS_ROOT: join(data, 'storage'), OR3_ADMIN_DATA_DIR: join(data, 'admin'),
            OR3_BASIC_AUTH_JWT_SECRET: 'or3-build-only-jwt-secret-not-for-runtime',
            OR3_BASIC_AUTH_REFRESH_SECRET: 'or3-build-only-refresh-secret-not-for-runtime',
            OR3_STORAGE_FS_TOKEN_SECRET: 'or3-build-only-storage-token-not-for-runtime',
            OR3_AUTH_INVITE_TOKEN_SECRET: 'or3-build-only-invite-token-not-for-runtime',
        },
    });
    const source = resolve('.output');
    const binding = 'server/node_modules/better-sqlite3/prebuilds/darwin-arm64.node';
    for (const required of ['server/index.mjs', binding, 'public/sw.js']) {
        if (!statSync(join(source, required)).size) throw Error('Incomplete Mac server bundle');
    }
    // A signed Mac app cannot contain the Windows and Linux libraries from the universal npm package.
    for (const name of ['server', 'public']) {
        cpSync(join(source, name), join(destination, name), {
            recursive: true, verbatimSymlinks: true,
            filter: file => !file.endsWith('.map') && (!file.endsWith('.node') || file.endsWith('/darwin-arm64.node')),
        });
    }
    for (const name of ['local-server.mjs', 'local-server-identity.mjs', 'local-server-access.mjs', 'local-server-backup.mjs', 'local-server.cnf'])
        cpSync(join(desktop, name), join(resources, name));
    if (directory) {
        if (new URL(directory).origin !== directory ||
            !statSync(join(resources, 'connector/dist/remote/workspace-host.js')).size) throw Error('Remote access host missing');
        writeFileSync(join(resources, 'remote-origin.txt'), directory);
    }
} finally {
    rmSync(data, { recursive: true, force: true });
}
