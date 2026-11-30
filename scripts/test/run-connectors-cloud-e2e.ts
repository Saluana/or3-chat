import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { prepareSourceSecrets } from '../../shared/dev/secrets';
import { createClient } from '@or3/secrets/client';
import { startCloudConnectorFixture } from '../../tests/e2e/fixtures/connectors-cloud';

const args = Bun.argv.slice(2);
const recovery = args.includes('--read-recovery');
const command = 'bun run test:e2e:connectors:cloud' + (recovery ? ' --read-recovery' : '');
const output = process.env.OR3_CONNECTORS_E2E_OUTPUT ??
    'test-results/connectors-' + (recovery ? 'read-recovery' : 'cloud');
const spec = recovery ? 'connectors-read-recovery.spec.ts' : 'connectors-cloud.spec.ts';
const dir = await realpath(await mkdtemp(join(tmpdir(), 'or3-connectors-cloud-')));
const prepare = () => prepareSourceSecrets(dir, { PATH: process.env.PATH, HOME: process.env.HOME,
    SSR_AUTH_ENABLED: 'true', NODE_ENV: 'development' }, { mode: 'auto' });
let vault: Awaited<ReturnType<typeof prepare>> | undefined;
let fixture: ReturnType<typeof startCloudConnectorFixture> | undefined;
let exitCode = 1;
try {
    await symlink(join(process.cwd(), 'node_modules'), join(dir, 'node_modules'));
    await writeFile(join(dir, 'package.json'), '{}');
    await writeFile(join(dir, 'fixture.env'), '');
    vault = await prepare();
    const env = vault.env;
    const client = createClient({ socketPath: env.NUXT_SECRETS_SOCKET_PATH!, tokenFile: env.NUXT_SECRETS_TOKEN_FILE!,
        vaultId: env.NUXT_SECRETS_VAULT_ID!, serviceUid: Number(env.NUXT_SECRETS_SERVICE_UID) });
    const control = crypto.randomUUID();
    fixture = startCloudConnectorFixture(control, async (action, userId, workspaceId, id) => {
        if (action === 'stop') { await vault?.close(); vault = undefined; return true; }
        if (action === 'start') { vault ??= await prepare(); return true; }
        if (action !== 'inspect' && action !== 'tombstone' && action !== 'seed-interrupted-connection') throw new Error('Unexpected fixture command');
        const entry = { scope: { namespace: env.NUXT_SECRETS_NAMESPACE!, ownerUserId: userId,
            workspaceId, consumerId: '@or3.connector.' + id }, name: 'credential' };
        if (action === 'seed-interrupted-connection')
            return (await client.put({ ...entry, expectedRevision: 0, value: JSON.stringify({
                accessToken: 'disposable-interrupted-key', grant: crypto.randomUUID(),
            }) })).state;
        const meta = await client.inspect(entry);
        if (action === 'tombstone' && meta?.state === 'available')
            return (await client.delete({ ...entry, expectedRevision: meta.ref.revision })).state;
        return meta?.state ?? null;
    });
    const probe = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => new Response() });
    const port = probe.port!;
    await probe.stop(true);
    const child = Bun.spawn(['node', 'node_modules/@playwright/test/cli.js', 'test', 'tests/e2e/' + spec,
        '--workers=1', '--reporter=line,json', '--retries=0', '--trace=off', '--output=' + output + '/browser', ...args.filter(arg => arg !== '--read-recovery' && arg !== '--background-routing')], {
        stdout: 'inherit', stderr: 'inherit', env: {
            PATH: process.env.PATH, HOME: process.env.HOME, CI: 'true', TEST: 'true',
            TMPDIR: process.env.TMPDIR, PLAYWRIGHT_BROWSERS_PATH: process.env.PLAYWRIGHT_BROWSERS_PATH,
            DOTENV_CONFIG_PATH: join(dir, 'fixture.env'), PLAYWRIGHT_JSON_OUTPUT_FILE: join(output, 'playwright.json'),
            OR3_PRODUCTION_JOURNEY_TEST_HARNESS: 'true',
            // All browser contexts share loopback, and multiple journeys reuse the bootstrap account.
            NUXT_LIMITS_OPERATION_RATE_LIMITS: JSON.stringify({
                'auth:session': { maxRequests: 180 },
                'auth:session:account': { maxRequests: 180 },
            }),
            SSR_AUTH_ENABLED: 'true', AUTH_PROVIDER: 'basic-auth', OR3_AUTH_PROVIDER: 'basic-auth',
            OR3_AUTH_REGISTRATION_MODE: 'invite_only', OR3_AUTH_AUTO_PROVISION: 'false', OR3_GUEST_ACCESS_ENABLED: 'false',
            OR3_LOCAL_PROVIDERS: 'false', OR3_USE_LOCAL_PACKAGES: 'false',
            OR3_BASIC_AUTH_DB_PATH: join(dir, 'auth.sqlite'), OR3_BASIC_AUTH_JWT_SECRET: crypto.randomUUID() + crypto.randomUUID(),
            OR3_BASIC_AUTH_REFRESH_SECRET: crypto.randomUUID() + crypto.randomUUID(),
            OR3_BASIC_AUTH_BOOTSTRAP_EMAIL: 'connectors-owner@example.test', OR3_BASIC_AUTH_BOOTSTRAP_PASSWORD: 'DisposableConnectors!123',
            OR3_AUTH_INVITE_TOKEN_SECRET: crypto.randomUUID() + crypto.randomUUID(), OR3_ADMIN_USERNAME: 'connector-admin',
            OR3_ADMIN_PASSWORD: 'DisposableConnectorsAdmin!123', OR3_ADMIN_SESSION_SECRET: crypto.randomUUID() + crypto.randomUUID(),
            OR3_SYNC_ENABLED: 'true', OR3_CLOUD_SYNC_ENABLED: 'true', OR3_SYNC_PROVIDER: 'sqlite', OR3_SQLITE_DB_PATH: join(dir, 'sync.sqlite'),
            OR3_STORAGE_ENABLED: 'true', OR3_STORAGE_PROVIDER: 'fs', NUXT_PUBLIC_STORAGE_PROVIDER: 'fs',
            OR3_STORAGE_FS_ROOT: join(dir, 'files'), OR3_STORAGE_FS_TOKEN_SECRET: crypto.randomUUID() + crypto.randomUUID(),
            OR3_ADMIN_DATA_DIR: join(dir, 'admin'),
            OR3_CONNECTORS_BACKGROUND_ROUTING: String(args.includes('--background-routing')),
            OR3_BACKGROUND_STREAMING_ENABLED: String(args.includes('--background-routing')),
            OR3_BACKGROUND_STREAMING_PROVIDER: 'sqlite', OR3_BACKGROUND_ENCRYPTION_KEY: crypto.randomUUID() + crypto.randomUUID(),
            OR3_SQLITE_DRIVER: 'better-sqlite3',
            // The fixture model bills the instance, so stopping the vault isolates connector custody.
            OR3_OPENROUTER_ALLOW_USER_OVERRIDE: 'false',
            OPENROUTER_API_KEY: 'disposable-fixture-model-key', OR3_OPENROUTER_API_KEY: 'disposable-fixture-model-key',
            NUXT_OPENROUTER_API_KEY: 'disposable-fixture-model-key', OR3_OPENROUTER_BASE_URL: fixture.url.origin + '/api/v1',
            NUXT_OPENROUTER_BASE_URL: fixture.url.origin + '/api/v1',
            OR3_OPENAI_API_KEY: 'disposable-fixture-openai-key', NUXT_OPENAI_API_KEY: 'disposable-fixture-openai-key',
            OR3_OPENAI_BASE_URL: fixture.url.origin + '/openai/v1', NUXT_OPENAI_BASE_URL: fixture.url.origin + '/openai/v1',
            ...Object.fromEntries(Object.entries(env).filter(([key]) => key.startsWith('NUXT_SECRETS_'))),
            OR3_CONNECTORS_E2E_ORIGIN: fixture.url.origin, OR3_CONNECTORS_E2E_CONTROL: control, PW_PORT: String(port),
        },
    });
    exitCode = await child.exited;
} finally {
    await fixture?.stop(true);
    await vault?.close();
    await rm(dir, { recursive: true, force: true });
    await mkdir(output, { recursive: true });
    const commit = Bun.spawnSync(['git', 'rev-parse', 'HEAD']).stdout.toString().trim();
    const worktreeDirty = Bun.spawnSync(['git', 'status', '--porcelain']).stdout.byteLength > 0;
    await writeFile(join(output, 'receipt.json'), JSON.stringify({ command, args, commit, worktreeDirty, exitCode, profile:
        'Installed Basic Auth + SQLite sync + filesystem storage + real Unix socket vault', syntheticFixturesRemoved: true }, null, 2) + '\n');
}
process.exitCode = exitCode;
