import 'dotenv/config';
import { defineConfig } from 'vitest/config';
import path from 'path';
import vue from '@vitejs/plugin-vue';

const rootDir = import.meta.dirname;

// Coding agents often run tests in several checkouts at once, so each run stays
// small. `--maxWorkers` and `VITEST_MAX_WORKERS` still override this.
const isAgentEnv = Boolean(
    process.env.CLAUDECODE ||
        process.env.CODEX_THREAD_ID ||
        process.env.CODEX_SANDBOX ||
        process.env.AI_AGENT ||
        process.env.T3_THREAD_ID
);
const localMaxWorkers = isAgentEnv ? 4 : '50%';

// Only jsdom and the opt-in live lane use the full Nuxt/Vue browser mocks.
// Scripts and release policy tests run without global setup.
export const appSetup = ['tests/setup-app.ts'];
export const nodeSetup = ['tests/setup-node.ts'];
const liveTests = '**/*.live.test.ts';

const pluginCompatibilityTests = [
    'app/composables/__tests__/action-surface-adapters.test.ts',
    'app/composables/__tests__/admin-extensions-surface-adapter.test.ts',
    'app/composables/__tests__/dashboard-navigation-surface-adapter.test.ts',
    'app/composables/__tests__/dashboard-profile.test.ts',
    'app/composables/__tests__/dashboard-records-surface-adapter.test.ts',
    'app/composables/__tests__/differential-surface-harness.test.ts',
    'app/composables/__tests__/editor-admin-profiles.test.ts',
    'app/composables/__tests__/editor-extensions-surface-adapter.test.ts',
    'app/composables/__tests__/history-footer-surface-adapters.test.ts',
    'app/composables/__tests__/pane-apps-surface-adapter.test.ts',
    'app/composables/__tests__/project-editor-surface-adapters.test.ts',
    'app/composables/__tests__/registry-family-profiles.test.ts',
    'app/composables/__tests__/sidebar-pages-surface-adapter.test.ts',
    'app/composables/__tests__/sidebar-pane-profiles.test.ts',
    'app/composables/__tests__/sidebar-sections-surface-adapter.test.ts',
    'app/composables/plugins/__tests__/bundled-v1-manager-runtime.test.ts',
    'app/utils/chat/__tests__/client-tool-surface-adapter.test.ts',
    'app/utils/chat/__tests__/tool-registry-profiles.test.ts',
];

const releasePolicyTests = [
    'tests/unit/assets-size.test.ts',
    'tests/unit/dev-wrapper.test.ts',
    'tests/unit/indexeddb-resilience-guard.test.ts',
    'tests/unit/nuxt-config-cache.test.ts',
    'tests/unit/nuxt-config-static-provider-boundary.test.ts',
    'tests/unit/provider-compatibility-matrix.test.ts',
    'tests/unit/sync-tx-scope-usage.test.ts',
];

export default defineConfig({
    plugins: [vue()],
    resolve: {
        // Prevent Vite from following symlinks to real paths, which would move
        // linked provider packages outside the project root and break bare imports.
        preserveSymlinks: true,
        // Force these modules to resolve from the host's node_modules, even when
        // files are loaded from linked provider packages with their own node_modules.
        dedupe: ['vue', 'nuxt', 'zod'],
        alias: {
            // Vue transforms static logo URLs into imports during component tests.
            '/logos': path.resolve(rootDir, 'public/logos'),
            // Resolve `@or3/plugin-sdk` subpaths to the live workspace source so
            // the host re-export shims and direct SDK imports share one module
            // instance under Vitest (the `file:` dependency in node_modules is a
            // copy and would otherwise create a duplicate class identity).
            '@or3/plugin-sdk/package-tree': path.resolve(
                rootDir,
                'packages/plugin-sdk/src/package-tree.ts'
            ),
            '@or3/plugin-sdk/package-archive': path.resolve(
                rootDir,
                'packages/plugin-sdk/src/cli/archive.ts'
            ),
            '@or3/plugin-sdk/candidate': path.resolve(
                rootDir,
                'packages/plugin-sdk/src/candidate.ts'
            ),
            '@or3/plugin-sdk/state-compatibility': path.resolve(
                rootDir,
                'packages/plugin-sdk/src/state-compatibility.ts'
            ),
            '@or3/plugin-sdk/profile': path.resolve(
                rootDir,
                'packages/plugin-sdk/src/profile.ts'
            ),
            '@or3/plugin-sdk/testing': path.resolve(
                rootDir,
                'packages/plugin-sdk/src/testing.ts'
            ),
            '@or3/plugin-sdk/manifest': path.resolve(
                rootDir,
                'packages/plugin-sdk/src/manifest.ts'
            ),
            '@or3/plugin-sdk/ui': path.resolve(
                rootDir,
                'packages/plugin-sdk/src/ui.ts'
            ),
            '@or3/plugin-sdk/portable': path.resolve(
                rootDir,
                'packages/plugin-sdk/src/portable.ts'
            ),
            '@or3/plugin-sdk/portable-runtime': path.resolve(
                rootDir,
                'packages/plugin-sdk/src/portable-runtime.ts'
            ),
            '@or3/plugin-sdk/host': path.resolve(
                rootDir,
                'packages/plugin-sdk/src/host.ts'
            ),
            '@or3/plugin-sdk/cards/vue': path.resolve(rootDir, 'packages/plugin-sdk/src/cards-vue.ts'),
            '@or3/plugin-sdk/cards': path.resolve(rootDir, 'packages/plugin-sdk/src/cards.ts'),
            '@or3/plugin-sdk': path.resolve(rootDir, 'packages/plugin-sdk/src/index.ts'),
            '#imports': path.resolve(rootDir, 'tests/stubs/nuxt-imports.ts'),
            '@nuxt/icon/runtime/components/index.js': path.resolve(rootDir, 'tests/stubs/nuxt-icon.ts'),
            '#build/nuxt-icon-client-bundle': path.resolve(rootDir, 'tests/stubs/nuxt-icon-client-bundle.ts'),
            '#build/or3/theme-icons': path.resolve(rootDir, 'tests/stubs/theme-icons.ts'),
            '#build/or3/bundled-plugin-catalog': path.resolve(
                rootDir,
                'tests/stubs/bundled-plugin-catalog.ts'
            ),
            '#or3-bundled-plugin-catalog': path.resolve(
                rootDir,
                'tests/stubs/bundled-plugin-catalog.ts'
            ),
            '~': path.resolve(rootDir, 'app'),
            '~~': path.resolve(rootDir),
            '~~/': path.resolve(rootDir) + '/',
            '#app': path.resolve(rootDir, 'tests/stubs/nuxt-app.ts'),
            'nuxt/app': path.resolve(rootDir, 'tests/stubs/nuxt-app.ts'),
        },
    },
    test: {
        globals: true,
        allowOnly: false,
        server: {
            deps: {
                inline: [
                    // Qualify the installed icon resolver with reactive app config.
                    /\/@nuxt\/icon\/dist\/runtime\/components\/(?:name|resolve-name)\.js$/,
                    // Keep the real toast owner's Nuxt #imports on host aliases.
                    /\/@nuxt\/ui\/dist\/runtime\/composables\/useToast\.js$/,
                    // Exercise the installed filesystem download route with the
                    // host's auth aliases at the real HTTP boundary.
                    /\/or3-provider-fs\/dist\/runtime\/server\//,
                    // Keep installed S3 scope checks on host Nuxt aliases;
                    // the canonical fixture supplies a mocked I/O client.
                    /\/or3-provider-s3\/dist\/runtime\/server\/storage\/s3-(?:storage-gateway-adapter|generation-gateway)\.js$/,
                    // Exercise the published SQLite provider (the exact pinned
                    // runtime version) against the host's real store/config
                    // aliases: background jobs, sync, auth and admin stores.
                    /\/or3-provider-sqlite\/dist\/runtime\/server\//,
                ],
            },
        },
        projects: [
            {
                extends: true,
                test: {
                    name: 'core-node',
                    setupFiles: nodeSetup,
                    environment: 'node',
                    include: [
                        'server/**/__tests__/**/*.test.ts',
                        'shared/**/__tests__/**/*.test.ts',
                        'packages/plugin-sdk/src/__tests__/**/*.test.ts',
                    ],
                    exclude: [
                        liveTests,
                        'shared/plugins/isolation/__tests__/**/*.test.ts',
                    ],
                },
            },
            {
                extends: true,
                test: {
                    name: 'core-app',
                    setupFiles: appSetup,
                    environment: 'jsdom',
                    include: [
                        'app/**/__tests__/**/*.test.ts',
                        'tests/unit/**/*.test.ts',
                    ],
                    exclude: [
                        '**/*.integration.test.ts',
                        liveTests,
                        ...pluginCompatibilityTests,
                        ...releasePolicyTests,
                    ],
                },
            },
            {
                extends: true,
                test: {
                    name: 'app-integration',
                    setupFiles: appSetup,
                    environment: 'jsdom',
                    include: ['app/**/*.integration.test.ts'],
                },
            },
            {
                extends: true,
                test: {
                    name: 'integration',
                    exclude: [liveTests],
                    setupFiles: appSetup,
                    environment: 'jsdom',
                    include: ['tests/integration/**/*.test.ts'],
                },
            },
            {
                extends: true,
                test: {
                    name: 'scripts',
                    exclude: [liveTests],
                    environment: 'node',
                    include: ['scripts/__tests__/**/*.test.ts'],
                },
            },
            {
                extends: true,
                test: {
                    name: 'plugin-compatibility',
                    exclude: [liveTests],
                    setupFiles: appSetup,
                    environment: 'jsdom',
                    include: [
                        ...pluginCompatibilityTests,
                        'shared/plugins/isolation/__tests__/**/*.test.ts',
                    ],
                },
            },
            {
                extends: true,
                test: {
                    name: 'release-policy',
                    environment: 'node',
                    include: releasePolicyTests,
                },
            },
            {
                extends: true,
                test: {
                    name: 'live',
                    setupFiles: appSetup,
                    environment: 'node',
                    // Named folders keep discovery out of the rest of the checkout.
                    include: ['{app,server,shared,scripts,tests,packages}/**/*.live.test.ts'],
                },
            },
        ],
        exclude: ['**/node_modules/**', '**/dist/**', '**/.nuxt/**', '**/.claude/**'],
        maxWorkers: process.env.CI ? undefined : localMaxWorkers,
        testTimeout: 10000,
        hookTimeout: 10000,
        bail: 1,
        coverage: {
            provider: 'v8',
            reportsDirectory: './coverage',
            reporter: ['text', 'html'],
            include: ['app/composables/chat/useStreamAccumulator.ts'],
            thresholds: {
                lines: 90,
                statements: 90,
                branches: 90,
                functions: 75, // helper functions covered adequately
            },
        },
    },
});
