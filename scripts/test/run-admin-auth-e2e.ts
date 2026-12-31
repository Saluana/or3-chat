#!/usr/bin/env bun

import { reservePort, runPlaywrightChild } from './e2e-launch';
import { inviteOnly } from './e2e-profile';
import { prepareSourceSecrets } from '../../shared/dev/secrets';
import { randomBytes } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const username = 'or3-e2e-admin';
const password = 'Or3AdminE2ePass123!';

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
        return await runPlaywrightChild([
            'tests/e2e/or3-cloud-auth.spec.ts',
            ...(mail ? ['--grep', 'Invite email lifecycle', '--reporter=line', '--trace=off'] : []),
            '--workers=1', '--reporter=line',
        ], process.cwd(), {
            ...process.env, ...inviteOnly,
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
        }, 'reject');
    } finally {
        await owner?.close();
        await rm(dataDir, { recursive: true, force: true });
    }
}

process.exitCode = await run();
