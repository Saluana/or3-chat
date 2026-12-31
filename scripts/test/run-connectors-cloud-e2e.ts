import { filesystemStorage, installedProviders, sqliteProfile, fixtureSecret, openRouterKey } from './e2e-profile';
import { reservePort, spawnPlaywright } from './e2e-launch';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { linkVaultProject, openFixtureVault, type FixtureVault } from './e2e-vault';
import { createClient } from '@or3/secrets/client';
import { startCloudConnectorFixture } from '../../tests/e2e/fixtures/connectors-cloud';

const args = Bun.argv.slice(2);
const recovery = args.includes('--read-recovery');
const command = 'bun run test:e2e:connectors:cloud' + (recovery ? ' --read-recovery' : '');
const output = process.env.OR3_CONNECTORS_E2E_OUTPUT ??
    'test-results/connectors-' + (recovery ? 'read-recovery' : 'cloud');
const spec = recovery ? 'connectors-read-recovery.spec.ts' : 'connectors-cloud.spec.ts';
const dir = await realpath(await mkdtemp(join(tmpdir(), 'or3-connectors-cloud-')));
let vault: FixtureVault | undefined;
let fixture: ReturnType<typeof startCloudConnectorFixture> | undefined;
let exitCode = 1;
try {
    await linkVaultProject(dir);
    await writeFile(join(dir, 'fixture.env'), '');
    vault = await openFixtureVault(dir);
    const env = vault.env;
    const client = createClient({ socketPath: env.NUXT_SECRETS_SOCKET_PATH!, tokenFile: env.NUXT_SECRETS_TOKEN_FILE!,
        vaultId: env.NUXT_SECRETS_VAULT_ID!, serviceUid: Number(env.NUXT_SECRETS_SERVICE_UID) });
    const control = crypto.randomUUID();
    fixture = startCloudConnectorFixture(control, async (action, userId, workspaceId, id) => {
        if (action === 'stop') { await vault?.close(); vault = undefined; return true; }
        if (action === 'start') { vault ??= await openFixtureVault(dir); return true; }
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
    const port = await reservePort();
    exitCode = await spawnPlaywright(['tests/e2e/' + spec,
        '--workers=1', '--reporter=line,json', '--retries=0', '--trace=off', '--output=' + output + '/browser', ...args.filter(arg => arg !== '--read-recovery' && arg !== '--background-routing')], {
            PATH: process.env.PATH, HOME: process.env.HOME, CI: 'true', TEST: 'true',
            TMPDIR: process.env.TMPDIR, PLAYWRIGHT_BROWSERS_PATH: process.env.PLAYWRIGHT_BROWSERS_PATH,
            DOTENV_CONFIG_PATH: join(dir, 'fixture.env'), PLAYWRIGHT_JSON_OUTPUT_FILE: join(output, 'playwright.json'),
            OR3_PRODUCTION_JOURNEY_TEST_HARNESS: 'true',
            // All browser contexts share loopback, and multiple journeys reuse the bootstrap account.
            NUXT_LIMITS_OPERATION_RATE_LIMITS: JSON.stringify({
                'auth:session': { maxRequests: 180 },
                'auth:session:account': { maxRequests: 180 },
            }),
            ...installedProviders, ...sqliteProfile(dir, 'connectors-owner@example.test', 'DisposableConnectors!123'),
            OR3_AUTH_INVITE_TOKEN_SECRET: fixtureSecret(), OR3_ADMIN_USERNAME: 'connector-admin',
            OR3_ADMIN_PASSWORD: 'DisposableConnectorsAdmin!123', OR3_ADMIN_SESSION_SECRET: fixtureSecret(),
            ...filesystemStorage(join(dir, 'files')), OR3_STORAGE_PROVIDER: 'fs',
            OR3_CONNECTORS_BACKGROUND_ROUTING: String(args.includes('--background-routing')),
            OR3_BACKGROUND_STREAMING_ENABLED: String(args.includes('--background-routing')),
            OR3_BACKGROUND_STREAMING_PROVIDER: 'sqlite', OR3_BACKGROUND_ENCRYPTION_KEY: fixtureSecret(),
            OR3_SQLITE_DRIVER: 'better-sqlite3',
            // The fixture model bills the instance, so stopping the vault isolates connector custody.
            OR3_OPENROUTER_ALLOW_USER_OVERRIDE: 'false',
            ...openRouterKey('disposable-fixture-model-key'), OR3_OPENROUTER_BASE_URL: fixture.url.origin + '/api/v1',
            NUXT_OPENROUTER_BASE_URL: fixture.url.origin + '/api/v1',
            OR3_OPENAI_API_KEY: 'disposable-fixture-openai-key', NUXT_OPENAI_API_KEY: 'disposable-fixture-openai-key',
            OR3_OPENAI_BASE_URL: fixture.url.origin + '/openai/v1', NUXT_OPENAI_BASE_URL: fixture.url.origin + '/openai/v1',
            ...env,
            OR3_CONNECTORS_E2E_ORIGIN: fixture.url.origin, OR3_CONNECTORS_E2E_CONTROL: control, PW_PORT: String(port),
        }, { cli: 'node' }).exited;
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
