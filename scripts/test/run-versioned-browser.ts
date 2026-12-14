/** Paid-network qualification. No argument forwarding or shared bucket fallback. */
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { newBrowserFixture, readGenerationTestConnection, versionedBrowserBucket } from './versioned-browser-bucket';

process.umask(0o077);
const exec = promisify(execFile);
const names = ['versioned storage browser roundtrip', 'offline edits and original upload survive a closed tab'];
const env = { PATH: process.env.PATH, HOME: process.env.HOME, USER: process.env.USER, TMPDIR: process.env.TMPDIR };
const files = ['tests/e2e/cloud-file-backup.spec.ts', 'tests/e2e/cloud-offline-recovery.e2e.ts'];
const cancelled = new AbortController();
const stop = () => cancelled.abort();
process.on('SIGTERM', stop);
process.on('SIGINT', stop);

async function freePort() {
    const socket = createServer();
    socket.listen(0, '127.0.0.1');
    await once(socket, 'listening');
    const address = socket.address();
    socket.close();
    await once(socket, 'close');
    if (!address || typeof address === 'string') throw new Error();
    return address.port;
}

async function run(mode: string, dir: string) {
    const live = mode === '--live';
    const db = join(dir, 'main', 'sync.sqlite');
    const journal = join(dir, 'independent', 'journal.sqlite');
    const dotenv = join(dir, 'empty.env');
    await writeFile(dotenv, '');
    const options = { ...env, CI: 'true', TEST: 'true', NUXT_TELEMETRY_DISABLED: '1', DOTENV_CONFIG_PATH: dotenv,
        OR3_TEST_VERSIONED_STORAGE: '1', OR3_STORAGE_PROVIDER: 's3', OR3_FILE_BACKUP_E2E_DIR: dir };
    const playwright = resolve('node_modules/.bin/playwright');
    const args = ['test', '-c', 'scripts/test/versioned-browser.config.ts', ...files, '--workers=1',
        '--retries=0', '--trace=off', '--output=' + join(dir, 'browser'), '-g', names.join('|')];

    // No server, credentials or S3 client for discovery. Never print child
    // output, including reporter failures that can contain signed URLs.
    const listing = await exec(playwright, [...args, '--list', '--reporter=list'], { env: options, signal: cancelled.signal });
    if (!listing.stdout.includes('Total: 2 tests in 2 files') || names.some(name => !listing.stdout.includes(name))) throw new Error();
    console.log('Selected two browser tests', ...names);
    if (mode === '--list') return;

    const connection = live ? await readGenerationTestConnection(process.env.OR3_GENERATION_TEST_ENV) : undefined;
    const fixture = connection && versionedBrowserBucket(connection);
    const { namespace, prefix, bucket } = fixture ?? newBrowserFixture();
    const endpoint = connection?.endpoint ?? 'https://disposable.invalid';
    await mkdir(join(dir, 'main'));
    await mkdir(join(dir, 'independent'));
    await exec(process.execPath, ['--import', 'tsx', 'scripts/storage/init-generation-journal.ts',
        '--database', db, '--journal', journal, '--namespace', namespace, '--endpoint', endpoint,
        '--bucket', bucket, '--prefix', prefix, '--new'], { env, signal: cancelled.signal });
    if (!fixture || !connection) {
        console.log('Dry run passed. Only test discovery and local journal initialization ran.');
        return;
    }
    const port = await freePort();
    const output = resolve('output/versioned-browser');
    await mkdir(output, { recursive: true, mode: 0o700 });
    const path = join(output, bucket + '.json');
    const report = { stage: 'creation', passed: 0, materializedWorkspaces: 0, verified: false, cleanupFailed: false };
    const save = (initial = false) => writeFile(path, JSON.stringify({ ...fixture.receipt, ...report }, null, 2) + '\n',
        { mode: 0o600, flag: initial ? 'wx' : 'w' });
    await save(true);
    console.log('Private receipt', 'output/versioned-browser/' + bucket + '.json');
    try {
        cancelled.signal.throwIfAborted();
        await fixture.create();
        report.stage = 'versioning and CORS';
        await save();
        await fixture.configure(port);
        report.stage = 'browser tests';
        await save();
        const { accessKeyId, secretAccessKey, sessionToken } = connection.credentials;
        const childEnv = {
            ...options, PW_PORT: String(port), SSR_AUTH_ENABLED: 'true', AUTH_PROVIDER: 'basic-auth', OR3_AUTH_PROVIDER: 'basic-auth',
            OR3_AUTH_REGISTRATION_MODE: 'invite_only', OR3_AUTH_AUTO_PROVISION: 'false', OR3_GUEST_ACCESS_ENABLED: 'false',
            OR3_LOCAL_PROVIDERS: 'false', OR3_USE_LOCAL_PACKAGES: 'false', OR3_BASIC_AUTH_DB_PATH: join(dir, 'main', 'auth.sqlite'),
            OR3_BASIC_AUTH_JWT_SECRET: randomUUID() + randomUUID(), OR3_BASIC_AUTH_REFRESH_SECRET: randomUUID() + randomUUID(),
            OR3_BASIC_AUTH_BOOTSTRAP_EMAIL: 'file-backup@example.test', OR3_BASIC_AUTH_BOOTSTRAP_PASSWORD: 'DisposableBackupSuite!123',
            OR3_SYNC_ENABLED: 'true', OR3_CLOUD_SYNC_ENABLED: 'true', OR3_SYNC_PROVIDER: 'sqlite',
            OR3_SQLITE_DB_PATH: db, OR3_SQLITE_DRIVER: 'better-sqlite3', OR3_SQLITE_PRAGMA_SYNCHRONOUS: 'FULL', OR3_SQLITE_PRAGMA_JOURNAL_MODE: 'WAL',
            OR3_STORAGE_ENABLED: 'true', OR3_CLOUD_STORAGE_ENABLED: 'true', NUXT_PUBLIC_STORAGE_PROVIDER: 's3',
            OR3_STORAGE_S3_ENDPOINT: endpoint, OR3_STORAGE_S3_REGION: connection.region, OR3_STORAGE_S3_BUCKET: bucket,
            OR3_STORAGE_S3_KEY_PREFIX: prefix, OR3_STORAGE_S3_FORCE_PATH_STYLE: 'true',
            OR3_STORAGE_S3_ACCESS_KEY_ID: accessKeyId, OR3_STORAGE_S3_SECRET_ACCESS_KEY: secretAccessKey, OR3_STORAGE_S3_SESSION_TOKEN: sessionToken,
            OR3_STORAGE_S3_GENERATION_NAMESPACE_ID: namespace, OR3_STORAGE_S3_GENERATION_JOURNAL_PATH: journal,
            OR3_STORAGE_S3_GENERATION_CLEANUP_ENABLED: 'true', OR3_MAX_CLOUD_FILE_SIZE_BYTES: String(64 * 1024 * 1024),
            OR3_BACKGROUND_STREAMING_ENABLED: 'false', NUXT_SECRETS_PROVIDER: '',
            OR3_ADMIN_DATA_DIR: join(dir, 'admin'), OR3_ADMIN_USERNAME: 'backup-audit', OR3_ADMIN_PASSWORD: 'DisposableAdminSuite!123',
            OR3_DEV_RESTART_STATE_DIR: join(dir, 'lifecycle'),
        };
        const result = await exec(playwright, [...args, '--reporter=json'], {
            env: childEnv, timeout: 600_000, maxBuffer: 16 * 1024 * 1024, signal: cancelled.signal,
        });
        const stats = JSON.parse(result.stdout).stats;
        if (stats?.expected !== 2 || stats.skipped || stats.unexpected || stats.flaky) throw new Error();
        report.passed = 2;
        report.stage = 'canonical verification';
        await save();
        const { DatabaseSync } = await import('node:sqlite');
        const sqlite = new DatabaseSync(db, { readOnly: true });
        try {
            const row = sqlite.prepare("SELECT count(DISTINCT workspace_id) AS count FROM storage_generation_uploads WHERE namespace_id=? AND state='materialized' AND purpose='upload'").get(namespace);
            if (row?.count !== 3) throw new Error();
            report.materializedWorkspaces = row.count;
        } finally { sqlite.close(); }
        report.verified = true;
        report.stage = 'cleanup';
    } finally {
        try {
            await fixture.cleanup();
            if (report.verified && fixture.receipt.removed) report.stage = 'complete';
        } catch {
            report.cleanupFailed = true;
            throw new Error();
        } finally {
            fixture.destroy();
            await save();
        }
    }
    console.log('Two browser tests passed. Three workspaces verified and temporary bucket removal confirmed.');
}

const args = process.argv.slice(2);
if (args.length !== 1 || !['--list', '--dry-run', '--live'].includes(args[0]!)) {
    console.error('Choose --list or --dry-run for offline checks. Paid tests require --live and OR3_GENERATION_TEST_ENV.');
    process.exitCode = 1;
} else {
    try {
        const dir = await mkdtemp('/tmp/or3-file-backup-cloud-');
        try { await run(args[0]!, dir); }
        finally { await rm(dir, { recursive: true, force: true }); }
    } catch {
        console.error('Browser qualification failed. For --live check the absolute private test file (mode 600) and inspect the receipt before retrying.');
        process.exitCode = 1;
    }
}
