#!/usr/bin/env bun

import { prepareSourceSecrets } from '../../shared/dev/secrets';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const username = 'or3-e2e-admin';
const password = 'Or3AdminE2ePass123!';

async function reservePort(): Promise<number> {
    const server = createServer();
    await new Promise<void>((resolvePromise, rejectPromise) => {
        server.once('error', rejectPromise);
        server.listen(0, '127.0.0.1', resolvePromise);
    });
    const address = server.address();
    const port =
        typeof address === 'object' && address !== null ? address.port : 0;
    await new Promise<void>((resolvePromise, rejectPromise) => {
        server.close((error) =>
            error ? rejectPromise(error) : resolvePromise()
        );
    });
    if (!port) throw new Error('Could not reserve a Playwright port');
    return port;
}

async function run(): Promise<number> {
    const dataDir = await mkdtemp(join(tmpdir(), 'or3-admin-auth-e2e-'));

    const mail = process.env.OR3_E2E_INVITE_EMAIL === '1';
    let owner: Awaited<ReturnType<typeof prepareSourceSecrets>> | undefined;
    try {
        if (mail) {
            owner = await prepareSourceSecrets(process.cwd(), { SSR_AUTH_ENABLED: 'true', PATH: process.env.PATH, HOME: process.env.HOME },
                { mode: 'auto', envFile: join(dataDir, '.env'), custodyRoot: dataDir });
        }
        const port = await reservePort();
        const child = spawn(
            'bunx',
            [
                'playwright',
                'test',
                'tests/e2e/or3-cloud-auth.spec.ts',
                ...(mail ? ['--grep', 'Invite email lifecycle', '--reporter=line', '--trace=off'] : []),
                '--workers=1',
                '--reporter=line',
            ],
            {
                cwd: process.cwd(),
                stdio: 'inherit',
                env: {
                    ...process.env,
                    SSR_AUTH_ENABLED: 'true',
                    AUTH_PROVIDER: 'basic-auth',
                    OR3_AUTH_PROVIDER: 'basic-auth',
                    OR3_GUEST_ACCESS_ENABLED: 'false',
                    OR3_AUTH_REGISTRATION_MODE: 'invite_only',
                    OR3_AUTH_AUTO_PROVISION: 'false',
                    OR3_SYNC_ENABLED: 'false',
                    OR3_CLOUD_SYNC_ENABLED: 'false',
                    // Auth needs a workspace store even with sync transfer off.
                    // Keep the harness on local SQLite, never the Convex default.
                    OR3_SYNC_PROVIDER: 'sqlite',
                    OR3_SQLITE_DB_PATH: join(dataDir, 'workspace.sqlite'),
                    OR3_BASIC_AUTH_DB_PATH: join(dataDir, 'auth.sqlite'),
                    OR3_BASIC_AUTH_JWT_SECRET: randomBytes(32).toString('hex'),
                    OR3_BASIC_AUTH_REFRESH_SECRET: randomBytes(32).toString('hex'),
                    OR3_STORAGE_ENABLED: 'false',
                    OR3_CLOUD_STORAGE_ENABLED: 'false',
                    OR3_ADMIN_AUTH_E2E_HARNESS: 'true',
                    OR3_ADMIN_DATA_DIR: dataDir,
                    OR3_ADMIN_USERNAME: username,
                    OR3_ADMIN_PASSWORD: password,
                    OR3_ADMIN_E2E_USERNAME: username,
                    OR3_ADMIN_E2E_PASSWORD: password,
                    // This disposable profile does not persist personal model credentials.
                    NUXT_SECRETS_PROVIDER: '',
                    ...(owner ? { ...owner.env, OR3_INVITE_PUBLIC_ORIGIN: 'https://mail.example.test',
                        OR3_AUTH_INVITE_TOKEN_SECRET: randomBytes(32).toString('hex') } : {}),
                    PW_PORT: String(port),
                },
            }
        );

        return await new Promise<number>((resolvePromise, rejectPromise) => {
            child.once('error', rejectPromise);
            child.once('exit', (code, signal) => {
                if (signal) {
                    rejectPromise(
                        new Error(`Playwright terminated by ${signal}`)
                    );
                    return;
                }
                resolvePromise(code ?? 1);
            });
        });
    } finally {
        await owner?.close();
        await rm(dataDir, { recursive: true, force: true });
    }
}

process.exitCode = await run();
