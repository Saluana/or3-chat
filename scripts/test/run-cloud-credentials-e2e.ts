import { filesystemStorage, installedProviders, sqliteProfile } from './e2e-profile';
import { reservePort, spawnPlaywright } from './e2e-launch';
import { mkdtemp, mkdir, rm, writeFile, realpath } from 'node:fs/promises';
import { join } from 'node:path';
import { linkVaultProject, openFixtureVault, type FixtureVault } from './e2e-vault';
import { execFileSync } from 'node:child_process';

const dir = await realpath(await mkdtemp('/tmp/or3-cloud-credentials-'));
let vaultOwner: FixtureVault | undefined;
let exitCode = 1;
try {
    await linkVaultProject(dir);
    vaultOwner = await openFixtureVault(dir);
    const port = await reservePort();
    await writeFile(join(dir, 'fixture.env'), '');
    exitCode = await spawnPlaywright(['tests/e2e/cloud-credentials.spec.ts', '--workers=1', '--reporter=line', '--retries=0', '--trace=retain-on-failure',
        '--output=test-results/cloud-credentials/browser'], {
        ...process.env, CI: 'true', TEST: 'true', DOTENV_CONFIG_PATH: join(dir, 'fixture.env'),
        ...installedProviders, ...sqliteProfile(dir, 'credential-audit@example.test', 'DisposableCredentialSuite!123'),
        ...filesystemStorage(join(dir, 'files')), OR3_STORAGE_PROVIDER: 'fs',
        OR3_BACKGROUND_STREAMING_ENABLED: 'false', ...vaultOwner.env,
        OR3_CREDENTIAL_E2E: 'true', PW_PORT: String(port), PW_SKIP_WEB_SERVER: 'false',
    }).exited;
} finally {
    await vaultOwner?.close();
    await rm(dir, { recursive: true, force: true });
    await mkdir('test-results/cloud-credentials', { recursive: true });
    await writeFile('test-results/cloud-credentials/receipt.json', JSON.stringify({
        commit: execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(),
        command: 'bun scripts/test/run-cloud-credentials-e2e.ts', exitCode, syntheticFixturesRemoved: true,
        profile: 'Installed providers, Basic Auth + SQLite + filesystem + automatically provisioned real local vault; Docker test separately verifies UID custody',
    }, null, 2));
}
process.exitCode = exitCode;
