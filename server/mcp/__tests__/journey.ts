import { spawn, execFileSync } from 'node:child_process';
import { createServer } from 'node:net';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { generateKeyPairSync, randomBytes } from 'node:crypto';
import { createInstanceAgentsPolicyStore } from '../../../shared/agents/server/instance-policy-store';
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { prepareSourceSecrets } from '../../../shared/dev/secrets';

const args = process.argv.slice(2);
const hermes = args.includes('--hermes');
const dotUI = args.includes('--dot-ui');
const dot = dotUI || args.includes('--dot');
const api = (dot && !dotUI) || hermes || args.includes('--api');
const output = dotUI ? 'test-results/or3-mcp-dot-ui' : dot ? 'test-results/or3-mcp-dot' : hermes ? 'test-results/or3-mcp-hermes' : api ? 'test-results/or3-mcp-api' : 'test-results/or3-mcp';
if (hermes && !process.env.OR3_HERMES_MODEL) throw Error('Choose a model with OR3_HERMES_MODEL. This makes real, paid calls.');
const spec = 'or3-mcp.spec.ts';
const command = 'bun server/mcp/__tests__/journey.ts';
const dir = await realpath(await mkdtemp(join(tmpdir(), 'or3-mcp-')));
const prepare = () => prepareSourceSecrets(dir, { PATH: process.env.PATH, HOME: process.env.HOME,
    SSR_AUTH_ENABLED: 'true', NODE_ENV: 'development' }, { mode: 'auto' });
let vault: Awaited<ReturnType<typeof prepare>> | undefined;

let exitCode = 1;
try {
    await symlink(join(process.cwd(), 'node_modules'), join(dir, 'node_modules'));
    await writeFile(join(dir, 'package.json'), '{}');
    await writeFile(join(dir, 'fixture.env'), '');
    await createInstanceAgentsPolicyStore(join(dir, 'admin')).setEnabled(true);
    vault = await prepare();
    const env = vault.env;
    const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
    const receiver = createServer().listen(0, '127.0.0.1');
    const probe = createServer().listen(0, '127.0.0.1');
    await Promise.all([once(receiver, 'listening'), once(probe, 'listening')]);
    const agent = 'http://127.0.0.1:' + (receiver.address() as AddressInfo).port;
    const port = (probe.address() as AddressInfo).port;
    probe.close();
    receiver.close();
    const child = spawn('node', ['node_modules/@playwright/test/cli.js', 'test', ...(api ? ['--config=server/mcp/__tests__/playwright.config.ts'] : ['tests/e2e/' + spec]),
        '--workers=1', '--reporter=line,json', '--retries=0', '--trace=off', '--output=' + output + '/browser', ...args.filter(arg => arg !== '--dot-ui' && arg !== '--dot' && arg !== '--api' && arg !== '--hermes')], {
        stdio: 'inherit', env: {
            PATH: process.env.PATH, HOME: process.env.HOME, CI: 'true', TEST: 'true',
            TMPDIR: process.env.TMPDIR, PLAYWRIGHT_BROWSERS_PATH: process.env.PLAYWRIGHT_BROWSERS_PATH,
            DOTENV_CONFIG_PATH: join(dir, 'fixture.env'), PLAYWRIGHT_JSON_OUTPUT_FILE: join(output, 'playwright.json'),
            OR3_PRODUCTION_JOURNEY_TEST_HARNESS: 'true',
            ...(hermes && { OR3_HERMES_MODEL: process.env.OR3_HERMES_MODEL }),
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

            OR3_SQLITE_DRIVER: 'better-sqlite3',
            OR3_MCP_DOT_ENABLED: String(dot),
            OR3_MCP_ENABLED: 'true', OR3_MCP_DISPATCH: 'true', OR3_MCP_CLIENT_ID: 'fixture',
            OR3_MCP_ORIGIN: 'http://127.0.0.1:' + port,
            OR3_MCP_REDIRECT_URI: agent + '/callback', OR3_MCP_FIXTURE_ROUTINE: agent + '/wake',
            OR3_MCP_KEY: randomBytes(32).toString('base64url'),
            OR3_MCP_JWKS: JSON.stringify({ keys: [privateKey.export({ format: 'jwk' })] }),
            PW_PORT: String(port),
            ...Object.fromEntries(Object.entries(env).filter(([key]) => key.startsWith('NUXT_SECRETS_'))),

        },
    });
    exitCode = (await once(child, 'exit') as [number | null])[0] ?? 1;
} finally {

    await vault?.close();
    await rm(dir, { recursive: true, force: true });
    await mkdir(output, { recursive: true });
    const commit = execFileSync('git', ['rev-parse', 'HEAD']).toString().trim();
    const worktreeDirty = execFileSync('git', ['status', '--porcelain']).byteLength > 0;
    await writeFile(join(output, 'receipt.json'), JSON.stringify({ command, args, commit, worktreeDirty, exitCode, profile:
        'Installed Basic Auth + SQLite sync + filesystem storage + real Unix socket vault', syntheticFixturesRemoved: true }, null, 2) + '\n');
}
process.exitCode = exitCode;
