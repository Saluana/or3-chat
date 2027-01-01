#!/usr/bin/env bun

import { filesystemStorage, fixtureSecret, openRouterKey, sqliteProfile } from './e2e-profile';
import { reservePort, spawnPlaywright } from './e2e-launch';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// The managed profile (Basic Auth + SQLite + filesystem storage, invite-only,
// guest access off) with no OpenRouter key. Every database, storage root, and
// the bootstrap user live in a disposable directory.
const dataDir = await mkdtemp(join(tmpdir(), 'or3-sign-in-gate-e2e-'));
const siteSettings = process.argv.includes('--site-settings');
const waitlist = process.argv.includes('--waitlist');
const withoutExtension = process.argv.includes('--without-extension');
// Signing in loads the model catalog. Keep discovery local and fail the
// journey if a signed-out action makes it as far as an inference endpoint.
let unexpectedRequests = 0;
const catalog = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch(request) {
        if (request.method === 'GET' && new URL(request.url).pathname === '/api/v1/models') {
            return Response.json({ data: [], links: { next: null }, total_count: 0 });
        }
        unexpectedRequests++;
        return new Response(null, { status: 404 });
    },
});
const catalogUrl = `http://127.0.0.1:${catalog.port}/api/v1`;
try {
    const args = [
        waitlist ? 'tests/e2e/cloud-waitlist.spec.ts' : 'tests/e2e/cloud-sign-in-gate.spec.ts',
        '--workers=1', '--reporter=line', '--trace=off',
        ...(waitlist ? ['--grep', 'optional waitlist:'] : siteSettings ? ['--grep', 'admin experience settings', '--output', 'test-results/admin-settings'] : []),
        ...(waitlist ? ['--output', withoutExtension ? 'test-results/waitlist-absent' : 'test-results/waitlist-enabled'] : []),
        ...process.argv.slice(2).filter(arg => !['--waitlist', '--without-extension', '--site-settings'].includes(arg)),
    ];
    const env = {
        ...process.env,
        // This host-only journey must not rebuild sibling dist folders used by a live dev server.
        ...(siteSettings ? { OR3_LOCAL_PROVIDERS: 'false' } : {}),
        ...sqliteProfile(dataDir, 'sign-in-gate-e2e@example.test', 'DisposableSignInGate!123'),
        OR3_CLOUD_WAITLIST_ENABLED: String(waitlist && !withoutExtension),
        OR3_AUTH_LOCK_PAGE_ENABLED: String(waitlist),
        OR3_AUTH_LOCK_PAGE_ADAPTER: 'default',
        OR3_PRODUCTION_JOURNEY_TEST_HARNESS: 'true',
        // Rapid disposable browser contexts share a loopback IP; production guards are unchanged.
        DISABLE_RATE_LIMIT: '1',
        OR3_AUTH_INVITE_TOKEN_SECRET: fixtureSecret(),
        ...filesystemStorage(join(dataDir, 'storage')), OR3_CLOUD_STORAGE_ENABLED: 'true',
        OR3_BACKGROUND_STREAMING_ENABLED: 'false',
        OR3_ADMIN_USERNAME: 'sign-in-gate-admin',
        OR3_ADMIN_PASSWORD: 'DisposableSignInGateAdmin!123',
        // The admin scope regression prepares an inactive V2 ZIP candidate.
        OR3_PLUGIN_RUNTIME_V2_ENABLED: 'true',
        OR3_PLUGIN_MODULE_LOADER_V2_ENABLED: 'true',
        ...openRouterKey(''),
        OR3_OPENROUTER_BASE_URL: catalogUrl,
        NUXT_OPENROUTER_BASE_URL: catalogUrl,
        // A personal .env vault is not part of this disposable profile.
        NUXT_SECRETS_PROVIDER: '',
        OR3_SIGN_IN_GATE_E2E_HARNESS: 'true',
        OR3_SITE_SETTINGS_RESTART_E2E: String(siteSettings),
        PW_SKIP_WEB_SERVER: 'false',
    };
    // Each run gets fresh ports but shares this profile's database and signing secrets.
    const run = async (selection: string[], overrides: Record<string, string> = {}) =>
        spawnPlaywright(selection, {
            ...env, ...overrides, PW_PORT: String(await reservePort()), OR3_DEV_HTTPS_PORT: String(await reservePort()),
        }, { cwd: process.cwd() }).exited;
    const explicitSelection = args.some(arg => /^--(?:shard|grep|grep-invert|list)(?:=|$)|^-g$/.test(arg));
    if (siteSettings || waitlist || explicitSelection) {
        process.exitCode = await run(args);
    } else {
        // Each shard gets a fresh loopback server and its own per-IP auth quota.
        // Nitro can enforce auth:session even with the dev limiter bypass set.
        let exitCode = 0;
        for (const shard of [1, 2]) {
            const status = await run([...args, `--shard=${shard}/2`, '--output', `test-results/sign-in-gate-${shard}`]);
            exitCode ||= status;
        }
        process.exitCode = exitCode;
    }
    if (process.exitCode === 0 && siteSettings) {
        const restartArgs = args.map(arg => arg === 'admin experience settings' ? 'admin settings persistence after restart'
            : arg === 'test-results/admin-settings' ? 'test-results/admin-settings-restart' : arg);
        process.exitCode = await run(restartArgs, { OR3_SITE_SETTINGS_RESTART_STAGE: 'true' });
    }
    if (process.exitCode === 0 && waitlist && !withoutExtension) {
        // A second Playwright-owned server opens the same database on fresh ports.
        // This proves persistence across process shutdown, without touching the user's server.
        const restartArgs = args.map(arg => arg === 'optional waitlist:' ? 'waitlist persistence after restart'
            : arg === 'test-results/waitlist-enabled' ? 'test-results/waitlist-restart' : arg);
        process.exitCode = await run(restartArgs);
    }
} finally {
    await catalog.stop(true);
    await rm(dataDir, { recursive: true, force: true });
    if (unexpectedRequests) throw new Error('Sign-in journey made unexpected requests to the local model service.');
}
