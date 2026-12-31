// @vitest-environment node
import { describe, it, expect, vi } from 'vitest';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { runWithNuxtContext } from '@nuxt/kit';
import type { Nuxt, NuxtHooks } from '@nuxt/schema';
import { isFileLoadingAllowed, resolveConfig, type UserConfig } from 'vite';

// Mock defineNuxtConfig to avoid Nuxt runtime dependency
vi.mock('#app', () => ({
    defineNuxtConfig: (config: Record<string, unknown>) => config,
}));

// Import after mocking
const defineNuxtConfig = (config: Record<string, unknown>) => config;
(globalThis as Record<string, unknown>).defineNuxtConfig = defineNuxtConfig;

function withRuntimeConfig<T>(tokenFile: string, run: () => T): T {
    return runWithNuxtContext({ options: { nitro: { runtimeConfig: { secrets: { tokenFile } } } } } as Nuxt, run);
}

it('keeps source custody and the effective Nitro bearer private inside the development file allowlist', async () => {
    const root = resolve(import.meta.dirname, '../..');
    const fixture = realpathSync.native(mkdtempSync(resolve(tmpdir(), 'or3-vite-custody-')));
    try {
        const privateDir = resolve(fixture, 'private[one]');
        const aliasDir = resolve(fixture, 'linked');
        mkdirSync(privateDir);
        symlinkSync(privateDir, aliasDir, 'dir');
        vi.stubEnv('NUXT_SECRETS_TOKEN_FILE', resolve(fixture, 'other-bearer'));
        vi.stubEnv('NITRO_SECRETS_TOKEN_FILE', resolve(aliasDir, 'machine-credential'));
        const { default: nuxtConfig } = await import('../../nuxt.config');
        const vite: UserConfig = { root, configFile: false, envDir: false,
            server: { fs: { ...nuxtConfig.vite?.server?.fs, allow: [fixture, root] } } };
        const extend = nuxtConfig.hooks?.['vite:extendConfig'] as NuxtHooks['vite:extendConfig'];
        await withRuntimeConfig('', () => extend(vite, { isClient: true, isServer: false }));
        const config = await resolveConfig(vite, 'serve');
        expect(isFileLoadingAllowed(config, resolve(fixture, 'public-control'))).toBe(true);
        expect(isFileLoadingAllowed(config, resolve(aliasDir, 'machine-credential'))).toBe(false);
        expect(isFileLoadingAllowed(config, resolve(privateDir, 'machine-credential'))).toBe(false);
        expect(isFileLoadingAllowed(config, resolve(root, 'app/app.vue'))).toBe(true);
        expect(isFileLoadingAllowed(config, resolve(root, '.or3-initial-credentials'))).toBe(false);
        for (const directory of ['.or3/secrets', '.or3-plugin-dev/projects/demo/.or3/secrets']) {
            expect(isFileLoadingAllowed(config, resolve(root, directory, 'service.token'))).toBe(false);
            expect(isFileLoadingAllowed(config, resolve(root, directory, 'vault/vault.sqlite'))).toBe(false);
        }
    } finally {
        vi.unstubAllEnvs();
        rmSync(fixture, { recursive: true, force: true });
    }
});

it('refuses a configured bearer inside Nitro public sources or output before serving or copying assets', async () => {
    const root = mkdtempSync(resolve(tmpdir(), 'or3-asset-roots-'));
    try {
        const source = resolve(root, 'public');
        const output = resolve(root, '.output/public');
        const outside = resolve(root, 'public-private');
        mkdirSync(source);
        symlinkSync(source, resolve(root, 'alias'), 'dir');
        const { default: config } = await import('../../nuxt.config');
        const init = config.hooks?.['nitro:init'] as NuxtHooks['nitro:init'];
        const start = (token: string) => withRuntimeConfig(token, () =>
            init({ options: { publicAssets: [{ dir: source }], output: { publicDir: output } } } as Parameters<NuxtHooks['nitro:init']>[0]));
        vi.stubEnv('NUXT_SECRETS_TOKEN_FILE', undefined);
        vi.stubEnv('NITRO_SECRETS_TOKEN_FILE', undefined);
        for (const dir of [source, output, resolve(root, 'alias')]) {
            expect(() => start(resolve(dir, 'nested/machine.token'))).toThrow(/token file.*public assets/i);
        }
        expect(() => start(resolve(outside, 'machine.token'))).not.toThrow();
        vi.stubEnv('NITRO_SECRETS_TOKEN_FILE', resolve(source, 'override.token'));
        expect(() => start(resolve(outside, 'machine.token'))).toThrow(/token file.*public assets/i);
    } finally {
        vi.unstubAllEnvs();
        rmSync(root, { recursive: true, force: true });
    }
});

it.skipIf(process.getuid?.() === 0)('allows a separate build user to lack search access to private custody', async () => {
    const root = mkdtempSync(resolve(tmpdir(), 'or3-asset-access-'));
    const custody = resolve(root, 'custody');
    mkdirSync(custody, { mode: 0o000 });
    try {
        const { default: config } = await import('../../nuxt.config');
        const init = config.hooks?.['nitro:init'] as NuxtHooks['nitro:init'];
        const token = resolve(custody, 'machine.token');
        vi.stubEnv('NUXT_SECRETS_TOKEN_FILE', token);
        const start = (publicDir: string) => withRuntimeConfig(token, () =>
            init({ options: { publicAssets: [], output: { publicDir } } } as unknown as Parameters<NuxtHooks['nitro:init']>[0]));
        expect(() => start(resolve(root, 'public'))).not.toThrow();
        expect(() => start(custody)).toThrow(/token file.*public assets/i);
    } finally {
        chmodSync(custody, 0o700);
        vi.unstubAllEnvs();
        rmSync(root, { recursive: true, force: true });
    }
});

it('uses bundled font files without asking Nuxt to rediscover them in public/', async () => {
    const { default: config } = await import('../../nuxt.config');
    const cssDir = resolve(import.meta.dirname, '../../app/assets/css');
    const css = readFileSync(resolve(cssDir, 'fonts.css'), 'utf8');
    const faces = [...css.matchAll(/@font-face\s*\{([^}]+)\}/g)];
    expect(faces.length).toBeGreaterThan(0);
    for (const [, face] of faces) {
        const name = face?.match(/font-family:\s*['"]([^'"]+)['"]/)?.[1];
        const url = face?.match(/url\(['"]([^'"]+)['"]\)/)?.[1];
        expect(config.fonts?.families).toContainEqual({ name, provider: 'none' });
        expect(url).toBeDefined();
        expect(readFileSync(resolve(cssDir, url!)).toString('ascii', 0, 4)).toBe('wOF2');
    }
});

describe('Nuxt config cache headers', () => {
    it('precaches runtime selector sheets alongside hashed themes without old redundant exports', async () => {
        const { default: config } = await import('../../nuxt.config');
        const { getManifest } = await import('@vite-pwa/workbox-build');
        expect(config.nitro?.routeRules?.['/themes/**']?.headers?.['cache-control'])
            .toBe('public,max-age=0,must-revalidate');
        const root = mkdtempSync(resolve(tmpdir(), 'or3-theme-cache-'));
        try {
            mkdirSync(resolve(root, 'themes'));
            for (const name of ['a2.css', 'liquid-glass.css', 'liquid-glass.ABc49.css']) {
                writeFileSync(resolve(root, 'themes', name), 'body{}');
            }
            const themeRoot = resolve(root, 'source');
            const buildDir = resolve(root, 'build');
            mkdirSync(resolve(themeRoot, '_shared'), { recursive: true });
            mkdirSync(resolve(buildDir, 'theme-css'), { recursive: true });
            writeFileSync(resolve(themeRoot, '_shared', 'theme-manifest.generated.ts'),
                'export const GENERATED_THEME_METADATA = ' + JSON.stringify([
                    { name: 'a2', dirName: 'a2', hasCssSelectorStyles: true, stylesheets: [] },
                    { name: 'liquid-glass', dirName: 'liquid-glass', hasCssSelectorStyles: true, stylesheets: ['./styles.css'] },
                ]));
            writeFileSync(resolve(buildDir, 'theme-css', 'a2.css'), 'body{}');
            const { themeStylesheetSyncPlugin } = await import('../../plugins/vite-theme-stylesheet-sync');
            const generateBundle = themeStylesheetSyncPlugin({ themeRoot, buildDir }).generateBundle;
            if (typeof generateBundle !== 'function') throw new Error('Missing theme asset emission hook');
            const emitted: string[] = [];
            generateBundle.call({
                environment: { config: { consumer: 'client' } },
                emitFile: ({ fileName, source }: { fileName: string; source: string }) => {
                    emitted.push(fileName);
                    mkdirSync(resolve(root, fileName, '..'), { recursive: true });
                    writeFileSync(resolve(root, fileName), source);
                },
            } as never, {} as never, {}, false);
            expect(emitted).toEqual(['themes/selectors/a2.css']);
            const { themeCssHref } = await import('../../app/theme/_shared/theme-head');
            expect(themeCssHref('a2', 'build')).toBe('/themes/selectors/a2.css?v=build');
            expect(themeCssHref('a2', 'build', true)).toBe('/themes/a2.css?v=build');
            expect(config.pwa?.generateSW?.ignoreURLParametersMatching).toContainEqual(/^v$/);
            const { manifestEntries } = await getManifest({
                globDirectory: root,
                globPatterns: ['themes/**/*.css'],
                globIgnores: config.pwa?.generateSW?.globIgnores,
            });
            expect(manifestEntries.map(entry => entry.url).sort()).toEqual([
                'themes/liquid-glass.ABc49.css', 'themes/selectors/a2.css',
            ]);
        } finally {
            rmSync(root, { recursive: true, force: true });
        }
    });

    it('should set immutable cache for /_nuxt/** assets', async () => {
        const { default: nuxtConfig } = await import('../../nuxt.config');
        const routeRules = nuxtConfig.nitro?.routeRules;
        expect(routeRules).toBeDefined();
        expect(routeRules?.['/_nuxt/**']?.headers?.['cache-control']).toBe(
            'public,max-age=31536000,immutable'
        );
    });

    it('should set immutable cache for /_fonts/** assets', async () => {
        const { default: nuxtConfig } = await import('../../nuxt.config');
        const routeRules = nuxtConfig.nitro?.routeRules;
        expect(routeRules).toBeDefined();
        expect(routeRules?.['/_fonts/**']?.headers?.['cache-control']).toBe(
            'public,max-age=31536000,immutable'
        );
    });

    it('should set long cache with stale-while-revalidate for static images', async () => {
        const { default: nuxtConfig } = await import('../../nuxt.config');
        const routeRules = nuxtConfig.nitro?.routeRules;
        expect(routeRules).toBeDefined();

        const expectedCacheControl =
            'public,max-age=604800,stale-while-revalidate=86400';

        for (const path of ['/logos/**', '/chat-artwork/**', '/lock-page/**', '/screenshots/**', '/favicon.ico', '/bird-on-cloud.webp']) {
            expect(routeRules?.[path]?.headers?.['cache-control'], path).toBe(expectedCacheControl);
        }
    });
});

it.each([
    ['https://trial.example.org', ['trial.example.org']],
    ['https://.example.org', undefined],
    ['invalid', undefined],
    ['http://trial.example.org', undefined],
] as const)('limits the Dot trial gateway to an exact HTTPS host for %s', async (origin, hosts) => {
    vi.resetModules();
    vi.stubEnv('OR3_DOT_TRIAL', 'true');
    vi.stubEnv('OR3_MCP_ORIGIN', origin);
    try {
        const { default: config } = await import('../../nuxt.config');
        expect(config.devServer?.allowedHosts).toEqual(hosts);
    } finally {
        vi.unstubAllEnvs();
        vi.resetModules();
    }
});
