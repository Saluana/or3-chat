// @vitest-environment node
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { build, createNitro } from 'nitropack';
import { expect, it, vi } from 'vitest';

vi.mock('../../plugins/vite-compact-client-chunks', () => ({
    compactClientChunksPlugin: () => ({ name: 'unused-client-only-plugin' }),
}));

const credentials = {
    OR3_ADMIN_PASSWORD: 'admin.auth.password',
    OR3_ADMIN_JWT_SECRET: 'admin.auth.jwtSecret',
    OR3_AUTH_INVITE_TOKEN_SECRET: 'auth.invite.tokenSecret',
    OPENROUTER_API_KEY: 'openrouterApiKey',
    OR3_OPENAI_API_KEY: 'openaiApiKey',
    CONVEX_SELF_HOSTED_ADMIN_KEY: 'sync.convexAdminKey',
    OR3_BACKGROUND_ENCRYPTION_KEY: 'backgroundJobs.encryptionKey',
    OR3_WEBHOOKS_ENCRYPTION_KEY: 'webhooks.encryptionKey',
    OR3_CONNECT_ENCRYPTION_KEY: 'connect.encryptionKey',
    OR3_CONNECT_CLOUDFLARE_API_TOKEN: 'connect.cloudflare.apiToken',
    OR3_PLUGIN_CONNECTION_SECRET: 'admin.pluginConnectionSecret',
    OR3_LIBRARY_LINK_SECRET: 'admin.libraryLinkSecret',
    NUXT_CLERK_SECRET_KEY: 'clerkSecretKey',
    NUXT_CLERK_MACHINE_SECRET_KEY: 'clerk.machineSecretKey',
    NUXT_CLERK_JWT_KEY: 'clerk.jwtKey',
    NUXT_CLERK_WEBHOOK_SIGNING_SECRET: 'clerk.webhookSigningSecret',
};

it.each(['nitro-prerender', 'cloudflare-module'] as const)('boots the same %s artifact with fresh or absent deployment credentials', async (preset) => {
    const dir = mkdtempSync(join(process.cwd(), '.runtime-credentials-'));
    try {
        const buildMarker = 'or3-build-only-fixture-';
        for (const name of Object.keys(credentials)) vi.stubEnv(name, buildMarker + name);
        vi.stubEnv('SSR_AUTH_ENABLED', 'true');
        vi.stubEnv('OR3_AUTH_PROVIDER', 'basic-auth');
        vi.stubEnv('OR3_SYNC_PROVIDER', 'sqlite');
        vi.stubEnv('OR3_CLOUD_SYNC_ENABLED', 'false');
        vi.stubEnv('OR3_CLOUD_STORAGE_ENABLED', 'false');
        vi.stubGlobal('defineNuxtConfig', (options: unknown) => options);
        const { default: config } = await import('../../nuxt.config');
        // Exercise the actual Nitro serialization, startup snapshot and per-request config.
        const handler = join(dir, 'check.mjs');
        writeFileSync(handler, `
            import { defineEventHandler } from 'h3';
            import { useRuntimeConfig } from 'nitropack/runtime';
            const matches = config => Object.entries(JSON.parse(process.env.EXPECTED))
                .every(([path, value]) => path.split('.').reduce((o, k) => o?.[k], config) === value);
            export default defineEventHandler(event => [matches(useRuntimeConfig()), matches(useRuntimeConfig(event))]);
        `);
        const server = join(dir, 'output');
        const defaults = structuredClone(config.runtimeConfig);
        // Nuxt modules can change private defaults after the OR3 source plan is evaluated.
        defaults.admin.auth.password = buildMarker + 'custom-admin';
        defaults.openaiApiKey = buildMarker + 'custom-ai';
        const clerk = Object.fromEntries(['secretKey', 'machineSecretKey', 'jwtKey', 'webhookSigningSecret']
            .map(key => [key, buildMarker + 'custom-clerk-' + key]));
        const nitro = await createNitro({
            ...config.nitro,
            rootDir: dir,
            preset,
            compatibilityDate: '2025-07-15',
            output: { serverDir: server },
            runtimeConfig: { ...defaults, clerk, nitro: { envPrefix: 'NUXT_' } },
            handlers: [{ route: '/check', handler }],
            // The fixture lives outside the host's server directory. Bundle host server
            // imports just as Nitro does when that directory is its source root.
            externals: { trace: false, inline: [join(process.cwd(), 'server')] },
            logLevel: 0,
        });
        nitro.hooks.hook('rollup:before', () => {
            Object.assign(nitro.options.runtimeConfig.public.branding, { appName: 'late module branding' });
        });
        try { await build(nitro); } finally { await nitro.close(); }
        const files = readdirSync(server, { recursive: true, withFileTypes: true });
        const containsMarker = files.some(file => file.isFile() &&
            readFileSync(join(file.parentPath, file.name)).includes(buildMarker));
        expect(containsMarker, 'build credentials persisted in the server artifact').toBe(false);

        const runtime = Object.fromEntries(Object.keys(credentials).map(name => [name, 'runtime-' + name]));
        const expected = Object.fromEntries(Object.entries(credentials).map(([name, path]) => [path, runtime[name]]));
        expected['clerk.secretKey'] = runtime.NUXT_CLERK_SECRET_KEY;
        expected['public.branding.appName'] = 'late module branding';
        const check = (env: Record<string, string>, values: Record<string, string | boolean>) => {
            const bindings = { ...env, EXPECTED: JSON.stringify(values) };
            const worker = preset === 'cloudflare-module';
            const run = worker ? `
                import { registerHooks } from 'node:module';
                const node = process;
                const bindings = JSON.parse(node.env.FIXTURE_BINDINGS);
                globalThis.fixtureWorkerBindings = bindings;
                // This preset uses Worker bindings without a native Node process.
                delete globalThis.process;
                registerHooks({ resolve(id, context, next) {
                    return id === 'cloudflare:workers'
                        ? { url: 'data:text/javascript,export const env=globalThis.fixtureWorkerBindings', shortCircuit: true }
                        : next(id, context);
                } });
                const { default: app } = await import('./index.mjs');
                const response = await app.fetch(new Request('http://fixture.test/check'), bindings, { waitUntil() {} });
                node.stdout.write(JSON.stringify(await response.json()));
            ` : `
                const { localFetch, closePrerenderer } = await import('./index.mjs');
                const response = await localFetch('/check');
                process.stdout.write(JSON.stringify(await response.json()));
                await closePrerenderer();
            `;
            const stdout = execFileSync(process.execPath, ['--input-type=module', '-e', run], {
                cwd: server, env: worker ? { FIXTURE_BINDINGS: JSON.stringify(bindings) } : bindings, encoding: 'utf8',
            });
            expect(JSON.parse(stdout)).toEqual([true, true]);
        };
        check(runtime, { ...expected, 'public.openRouter.hasInstanceKey': true, 'public.openai.hasInstanceKey': true });
        check({ ...runtime, NUXT_ADMIN_AUTH: JSON.stringify({ password: 'nested-override' }) }, {
            ...expected, 'admin.auth.password': 'nested-override',
        });
        // Explicit Nuxt overrides win. The admin signing key is the documented webhook fallback.
        delete runtime.OR3_WEBHOOKS_ENCRYPTION_KEY;
        check({ ...runtime, OR3_ADMIN_PASSWORD: '1234', NUXT_OPENAI_API_KEY: 'override' }, {
            ...expected, 'admin.auth.password': '1234', openaiApiKey: 'override',
            'webhooks.encryptionKey': runtime.OR3_ADMIN_JWT_SECRET,
        });
        check({}, { ...Object.fromEntries(Object.values(credentials).map(path => [path, ''])),
            'clerk.secretKey': '', 'public.openRouter.hasInstanceKey': false, 'public.openai.hasInstanceKey': false });
    } finally {
        vi.unstubAllEnvs();
        vi.unstubAllGlobals();
        rmSync(dir, { recursive: true, force: true });
    }
}, 60_000);
