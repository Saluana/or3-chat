/** Local integration only. A new disposable vault with synthetic values and
 * identities, no deployment environment or third-party network credentials. */
import { vaultRuntime } from '../../shared/dev/vault-runtime';
import { spawn, execFileSync, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { createClient } from '@or3/secrets/client';
import { expect, it, vi } from 'vitest';
import { registerDeletionService, type DeletionService } from '../../server/utils/account-deletion/registry';
import { eraseAccountSecrets, requireVaultClosureReady } from '../../server/utils/account-deletion/secrets';
import { getActiveSecretStore, registerSecretStore } from '../../server/secrets/registry';

const config = vi.hoisted(() => ({ secrets: { provider: 'or3-secrets', namespace: 'fixture', vaultId: '' } }));
vi.mock('#imports', () => ({ useRuntimeConfig: () => config }));

it.runIf(process.env.RUN_LIVE_TESTS === '1')('erases the requested account in a fresh OR3 vault, including a disabled consumer and departed workspace', async () => {
    const dir = mkdtempSync(join(realpathSync('/tmp'), 'or3-vault-'));
    const env = { PATH: process.env.PATH, HOME: dir, TMPDIR: dir };
    const executable = ['--config=/dev/null', '--no-env-file', resolve('node_modules/@or3/secrets/dist/cli.js')];
    const vault = join(dir, 'vault'), operator = join(dir, 'operator'), tokenFile = join(dir, 'service');
    const socketPath = join(dir, 'run/socket'), receipt = join(dir, 'receipt'), catalog = join(dir, 'ledger/scopes.sqlite');
    const options = ['--vault-dir', vault, '--key-file', join(dir, 'master')];
    const cli = (...args: string[]) => execFileSync(vaultRuntime(), [...executable, ...args], { env, encoding: 'utf8' });
    let server: ChildProcess | undefined, closed = false;
    async function start() {
        server = spawn(vaultRuntime(), [...executable, 'serve', ...options, '--socket', socketPath], { env, stdio: 'ignore' });
        for (let i = 0; i < 200 && server.exitCode === null && !existsSync(socketPath); i++) await sleep(25);
        expect(existsSync(socketPath)).toBe(true);
    }
    async function stop() {
        if (server && server.exitCode === null && !server.signalCode) {
            const exited = once(server, 'exit');
            server.kill('SIGTERM');
            await exited;
        }
        server = undefined;
    }
    const release = registerDeletionService({ isClosed: (id: string) => closed && id === 'alice' } as DeletionService);
    try {
        mkdirSync(join(dir, 'run'), { mode: 0o700 });
        mkdirSync(join(dir, 'ledger'), { mode: 0o700 });
        const { vaultId } = JSON.parse(cli('init', ...options, '--operator-file', operator));
        config.secrets.vaultId = vaultId;
        await start();
        cli('token', 'issue', '--socket', socketPath, '--vault-id', vaultId, '--token-file', operator, '--kind', 'service',
            '--namespace', 'fixture', '--capabilities', 'metadata,write,delete', '--expires-in', '1h', '--out-file', tokenFile);
        const client = createClient({ socketPath, tokenFile, vaultId });
        const target = { namespace: 'fixture', ownerUserId: 'alice', workspaceId: 'departed', consumerId: 'disabled' };
        const peer = { ...target, ownerUserId: 'bob' };
        const current = { ...target, workspaceId: 'shared', consumerId: '@or3.connector.example' };
        const personal = { ...target, workspaceId: '@account', consumerId: '@or3.openrouter' };
        const put = { name: 'api-key', expectedRevision: 0, value: 'synthetic' };
        for (const scope of [target, peer, personal]) await client.put({ scope, ...put });
        await stop();
        writeFileSync(receipt, cli('audit', 'verify', ...options), { mode: 0o600 });
        execFileSync(process.execPath, ['--import', 'tsx', 'scripts/storage/init-account-vault.ts',
            '--database', join(vault, 'vault.sqlite'), '--namespace', 'fixture', '--receipt', receipt, '--catalog', catalog, '--vault-id', vaultId], { env });
        vi.stubEnv('OR3_ACCOUNT_DELETION_VAULT_CATALOG_PATH', catalog);
        registerSecretStore({ id: 'or3-secrets', create: () => ({ ...client, available: async () => { await client.probe(); } }) });
        await start();
        requireVaultClosureReady();
        await getActiveSecretStore()!.put({ scope: current, ...put });
        closed = true;
        await eraseAccountSecrets({ userId: 'alice', providerUserId: 'external', providerId: 'clerk' },
            { sharedWorkspaceIds: [], memberWorkspaceIds: [], privateWorkspaceIds: [], revision: 'r' });
        for (const scope of [target, current, personal]) {
            expect(await client.inspect({ scope, name: put.name })).toMatchObject({ state: 'deleted', ref: { revision: 2 } });
        }
        expect(await client.inspect({ scope: peer, name: put.name })).toMatchObject({ state: 'available', ref: { revision: 1 } });
        await stop();
        expect(JSON.parse(cli('audit', 'verify', ...options, '--receipt-file', receipt)).vaultId).toBe(vaultId);
    } finally {
        await stop();
        release();
        vi.unstubAllEnvs();
        rmSync(dir, { recursive: true, force: true });
    }
}, 45_000);
