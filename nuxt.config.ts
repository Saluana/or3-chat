import { fileURLToPath } from 'node:url';
import { operator } from './shared/config/source-env';
// https://nuxt.com/docs/api/configuration/nuxt-config
import { useNuxt, useRuntimeConfig as useBuildRuntimeConfig } from '@nuxt/kit';
import type { Plugin } from 'vite';
import { writeFileSync, existsSync, readdirSync, readFileSync, realpathSync } from 'node:fs';
import { brotliCompressSync, gzipSync } from 'node:zlib';
import { basename, dirname, join, resolve, sep } from 'path';
import { or3CloudConfig } from './config.or3cloud';
import { or3Config } from './config.or3';
import { printStartupBanner as printOr3StartupBanner } from './shared/dev/startup-banner';
import { filterPortableClientReexport } from './shared/config/auto-imports';
import { attachDevHttpsListener } from './shared/dev/https-listener';
import { discoverNonCorePlugins } from './shared/plugins/safe-mode';
import { requiredProviderModules } from './shared/cloud/provider-compatibility';
import { readProviderMetadata } from './shared/cloud/provider-metadata';
import { modulePackageName, resolveModuleEntry } from './shared/config/module-resolution';
import { buildApplicationPlan } from './shared/config/application-plan';
import { applyDeploymentCredentials } from './server/secrets/runtime-environment.mjs';
import { stripBrokenOpenRouterSourcemapsPlugin } from './plugins/vite-strip-broken-openrouter-sourcemaps';
import { agentLinkWasmPlugin } from './plugins/vite-agent-link-wasm';
import { pruneEmptyStyles, unresolved } from './plugins/vite-omit-empty-style-dependencies';
import { unwrapColorMixPlugin } from './plugins/vite-unwrap-color-mix';
import { compactClientChunksPlugin } from './plugins/vite-compact-client-chunks';
import { compactGeneratedDataPlugin } from './plugins/vite-compact-generated-data';
import { mermaidFramePlugin } from './plugins/vite-mermaid-frame.mjs';
import { resolveDevProviderModule } from './shared/dev/local-providers';
import { resolveLocalPackageAliases } from './shared/dev/local-packages';
import { hostEsmFacadeImportMapScript, HOST_ESM_FACADE_IMPORTS } from './shared/plugins/host-esm-facade';
import { documentationIndex, pwaRuntimeCaching, staticPayloadAliases } from './shared/config/pwa-cache';
import { renderOfflineShell } from './shared/config/offline-shell';
import materialIcons from './app/theme/_shared/material-icon-collection';
import { DEFAULT_ICONS } from './app/config/icon-tokens';
import { clientBundleIconNames, loadThemeIconSources } from './shared/config/theme-icon-sources';

const env = operator.environment;
// Source themes register their icon collections and token maps by convention
// (see shared/config/theme-icon-sources.ts); no per-theme edits are needed here.
const themeIconSources = await loadThemeIconSources(resolve(__dirname, 'app/theme'));
const customIconCollections = [materialIcons, ...themeIconSources.collections];
const runtimeCredentials = resolve(__dirname, 'server/secrets/runtime-environment.mjs');

// The build user may lack search access to custody. Resolve the closest
// searchable ancestor, keeping the rest of a private or future path literal.
function canonicalAssetPath(path: string): string {
    try { return realpathSync.native(path); }
    catch (error) {
        const { code } = error as NodeJS.ErrnoException;
        const parent = dirname(path);
        if (parent === path || (code !== 'ENOENT' && code !== 'EACCES' && code !== 'EPERM')) throw error;
        return join(canonicalAssetPath(parent), basename(path));
    }
}

function credentialPaths(): string[] {
    const token: unknown = useBuildRuntimeConfig().secrets?.tokenFile;
    const paths = typeof token === 'string' && token ? [resolve(token)] : [];
    const sqlite = process.env.OR3_EMBEDDED_SECRETS_PATH;
    if (sqlite) {
        for (const suffix of ['', '-journal', '-shm', '-wal']) paths.push(resolve(sqlite + suffix));
    }
    return [...new Set([...paths, ...paths.map(canonicalAssetPath)])];
}

// SSR auth is gated by environment variable to preserve static builds
const isSsrAuthEnabled = or3CloudConfig.auth.enabled;
const isScrollTestHarnessEnabled =
    process.env.OR3_SCROLL_TEST_HARNESS === 'true';
const isProductionJourneyTestHarnessEnabled =
    process.env.OR3_PRODUCTION_JOURNEY_TEST_HARNESS === 'true';
const isStaticGenerateBuild = process.argv.includes('generate');
const macServerBuild = process.env.OR3_MAC_SERVER_BUILD === 'true' && !isStaticGenerateBuild;
const shouldLoadCloudProviderModules =
    isSsrAuthEnabled && !isStaticGenerateBuild;
if (process.env.OR3_HOSTED_BILLING_ENABLED === 'true' && !isStaticGenerateBuild && !isSsrAuthEnabled) {
    throw new Error('Hosted billing requires SSR_AUTH_ENABLED=true.');
}

const sqliteRuntime = process.env.OR3_SQLITE_DRIVER?.trim().toLowerCase() ||
    'better-sqlite3';
const sqliteNativeTraceIncludes =
    sqliteRuntime === 'turso' || sqliteRuntime === 'libsql'
        ? [resolve(__dirname, 'node_modules/libsql/index.js')]
        : sqliteRuntime === 'bun' ||
            sqliteRuntime === 'bun:sqlite' ||
            sqliteRuntime === 'd1' ||
            sqliteRuntime === 'cloudflare-d1' ||
            sqliteRuntime === 'cloudflare'
          ? []
          : [resolve(__dirname, 'node_modules/better-sqlite3/lib/index.js')];

// Sibling source checkouts are used for every `nuxt dev` run and fall back to
// the installed registry package per alias, so one missing or renamed checkout
// never breaks the app.
const localPackages = resolveLocalPackageAliases(__dirname);
const localPackageAliases = [...localPackages.aliases];

// Client asset output, recorded at build so the manifest hook can inspect files.
let clientAssetsDir: string | undefined;

// Nuxt evaluates every client plugin module in one task. Load the list in
// stages instead. The stages are extra inputs only so the bundler keeps their
// modules in the startup chunks; build:manifest strips their entry status.
const bootStages = ['stage-schemas', 'stage-data', 'stage-session', 'stage-plugins'];
const stagedEntry: Plugin = {
    name: 'or3:staged-entry',
    apply: 'build',
    enforce: 'pre',
    applyToEnvironment: environment => environment.config.consumer === 'client',
    transform(code, id) {
        if (!/\/nuxt\/dist\/app\/entry\.js$/.test(id.replaceAll('\\', '/').split('?')[0]!)) return;
        const next = code
            .replace('import plugins from "#build/plugins";', 'import { loadBootPlugins } from "~/boot/stages";')
            .replaceAll('await applyPlugins(nuxt, plugins)', 'await applyPlugins(nuxt, await loadBootPlugins())');
        if (!next.includes('await loadBootPlugins()') || next.includes('"#build/plugins"')) this.error('Nuxt entry changed; update or3:staged-entry');
        return { code: next, map: null };
    },
};

// Vite waits for CSS before evaluating a dynamic import. Filtering only the
// SSR manifest leaves an empty stylesheet in the provider and theme imports,
// which then fetch it after the app entry runs. Remove the dependency before
// Vite constructs those lists. URL assets and real styles remain untouched.
const omitEmptyStyleDependencies: Plugin = {
    name: 'or3:omit-empty-style-dependencies',
    apply: 'build',
    applyToEnvironment: environment => environment.config.consumer === 'client',
    augmentChunkHash: () => 'or3:omit-empty-style-dependencies:v3',
    generateBundle: {
        order: 'pre',
        handler(_output, bundle) {
            pruneEmptyStyles(bundle);
        },
    },
};

const UNHASHED_IMAGE_CACHE = {
    headers: { 'cache-control': 'public,max-age=604800,stale-while-revalidate=86400' },
};
function publicImageCacheRules(): Record<string, typeof UNHASHED_IMAGE_CACHE> {
    const rules: Record<string, typeof UNHASHED_IMAGE_CACHE> = {};
    for (const dir of ['logos', 'chat-artwork', 'lock-page', 'screenshots']) {
        rules[`/${dir}/**`] = UNHASHED_IMAGE_CACHE;
    }
    const publicDir = resolve(__dirname, 'public');
    if (!existsSync(publicDir)) return rules;
    for (const name of readdirSync(publicDir)) {
        if (/\.(?:ico|png|svg|webp|avif|jpe?g)$/.test(name)) rules[`/${name}`] = UNHASHED_IMAGE_CACHE;
    }
    return rules;
}

// The SDK checkout exposes TypeScript source through its `exports`. Vite can
// transpile that source, but Nitro's Rollup pipeline cannot parse TypeScript
// inside `node_modules`, so point both at the workspace source (the same live
// source Vitest aliases) whenever this is the OR3 source checkout. Generated
// projects and deployment images without the workspace fall back to the
// installed `@or3/plugin-sdk` package.
const pluginSdkSourceRoot = resolve(__dirname, 'packages/plugin-sdk/src');
const hasPluginSdkSource = existsSync(resolve(pluginSdkSourceRoot, 'index.ts'));
const pluginSdkSourceAliases: Record<string, string> = hasPluginSdkSource
    ? {
          '@or3/plugin-sdk/cards/vue': resolve(
              pluginSdkSourceRoot,
              'cards-vue.ts'
          ),
          '@or3/plugin-sdk/cards/react': resolve(
              pluginSdkSourceRoot,
              'cards-react.ts'
          ),
          '@or3/plugin-sdk/cards': resolve(pluginSdkSourceRoot, 'cards.ts'),
          '@or3/plugin-sdk/ui': resolve(pluginSdkSourceRoot, 'ui.ts'),
          '@or3/plugin-sdk/host': resolve(pluginSdkSourceRoot, 'host.ts'),
          '@or3/plugin-sdk/package-tree': resolve(
              pluginSdkSourceRoot,
              'package-tree.ts',
          ),
          '@or3/plugin-sdk/state-compatibility': resolve(
              pluginSdkSourceRoot,
              'state-compatibility.ts',
          ),
          '@or3/plugin-sdk/package-archive': resolve(
              pluginSdkSourceRoot,
              'cli/archive.ts',
          ),
          '@or3/plugin-sdk/candidate': resolve(
              pluginSdkSourceRoot,
              'candidate.ts',
          ),
          // Server-side setup descriptors are parsed with the shared SDK
          // parser, so the package profile source must resolve to the
          // transformable source in a checkout build.
          '@or3/plugin-sdk/profile': resolve(pluginSdkSourceRoot, 'profile.ts'),
          // The root entry too: a plugin loaded from a sibling checkout must
          // resolve the *same* SDK instance this app runs, or its `ui` helpers
          // come from a second copy with a different shape.
          '@or3/plugin-sdk': resolve(pluginSdkSourceRoot, 'index.ts'),
      }
    : {};
const pluginSdkViteAliases = Object.entries(pluginSdkSourceAliases)
    .map(([find, replacement]) => ({ find, replacement }))
    .sort((left, right) => right.find.length - left.find.length);

// Keep cloud discovery outside the helpers: static/offline/setup need no provider files.
if (isStaticGenerateBuild && isSsrAuthEnabled) {
    throw new Error(
        '[or3-config] Static generation cannot enable server auth. Use bun run generate:static or a server build.',
    );
}
const providerMetadata =
    shouldLoadCloudProviderModules && !env.OR3_PLUGIN_WATCH_ROOT
        ? readProviderMetadata(__dirname)
        : { modules: [], warnings: [] };
const configuredPluginModules =
    discoverNonCorePlugins(
        or3CloudConfig.admin,
        () =>
            or3Config.extensions?.plugins?.modules?.filter((id) => id.trim()) ??
            [],
    ) ?? [];
const moduleIds = [
    ...new Set(
        [
            ...providerMetadata.modules,
            ...(shouldLoadCloudProviderModules ? ['@or3/secrets/nuxt'] : []),
            ...requiredProviderModules(or3CloudConfig, env).map(
                ({ moduleId }) => moduleId,
            ),
            ...configuredPluginModules.filter(
                (id) =>
                    shouldLoadCloudProviderModules ||
                    !modulePackageName(id)
                        ?.split('/')
                        .at(-1)
                        ?.startsWith('or3-provider-'),
            ),
        ].map((id) => id.trim()),
    ),
];
const availableModules = new Map(
    moduleIds.map((id) => [
        id,
        resolveModuleEntry(resolveDevProviderModule(id, env), __dirname),
    ]),
);
const result = buildApplicationPlan({
    or3Config,
    or3CloudConfig,
    env,
    modules: availableModules,
    isStaticGenerateBuild,
    now: Date.now(),
});
if (!result.ok)
    throw new Error(
        `[or3-config] Invalid application configuration:\n- ${result.errors.join('\n- ')}`,
    );
const applicationPlan = result.plan;
for (const warning of [...providerMetadata.warnings, ...result.warnings])
    console.warn(warning);
const effectiveSsrAuthEnabled = applicationPlan.features.auth.enabled;
const effectiveSyncEnabled = applicationPlan.features.sync.enabled;
const effectiveStorageEnabled = applicationPlan.features.storage.enabled;

// Branding defaults (sourced from or3Config)
const appName = or3Config.site.name;
const or3Version = String((JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8')) as { version?: string }).version ?? '');
const appShortName = appName.length > 12 ? appName.slice(0, 12) : appName;
const docsIndex = documentationIndex(resolve(__dirname, 'public'));
const pwaNavigateFallback = isStaticGenerateBuild ? '/index.html' : null;
// Server builds never serve prerendered HTML online; this shell is precached
// and used only when a navigation fails because the network is unavailable.
const pwaOfflineShell = '/200.html';
let offlineClientManifest: Parameters<typeof renderOfflineShell>[0] | undefined;
const pwaOpenRouterCallbackFallback = isStaticGenerateBuild
    ? '/openrouter-callback/index.html'
    : pwaOfflineShell;

export default defineNuxtConfig({
    // The Clerk instance may be shared with Marketplace. Change only this
    // host's in-app sign-in heading, not the identity provider's branding.
    ...(effectiveSsrAuthEnabled && or3CloudConfig.auth.provider === 'clerk'
        ? {
              clerk: {
                  localization: {
                      signIn: {
                          start: {
                              title: 'Sign in to OR3 Chat',
                              titleCombined: 'Continue to OR3 Chat',
                          },
                      },
                  },
              },
          }
        : {}),
    // No first-run consent prompt; OR3 does not send usage data.
    telemetry: false,
    ...(process.env.NODE_ENV !== 'production' && process.env.OR3_CONNECTORS_BACKGROUND_ROUTING === 'true'
        ? { plugins: [resolve(__dirname, 'tests/e2e/fixtures/connector-routing-plugin.client.ts')] }
        : {}),
    ...(process.env.OR3_DOT_TRIAL === 'true' && process.env.NODE_ENV !== 'production'
        ? { buildDir: resolve(__dirname, '.nuxt-dot-trial') }
        : process.env.OR3_PLUGIN_WATCH_ROOT && process.env.OR3_PLUGIN_DEV_PROFILE
        ? { buildDir: resolve(__dirname, '.nuxt-plugin-dev', basename(process.env.OR3_PLUGIN_DEV_PROFILE)) }
        : process.env.OR3_PRODUCTION_JOURNEY_TEST_HARNESS === 'true'
            ? { buildDir: resolve(__dirname, '.nuxt-e2e-journeys') }
            : isScrollTestHarnessEnabled
                ? { buildDir: resolve(__dirname, '.nuxt-e2e-scroll') }
                : process.env.OR3_TOOL_CARDS_TEST_HARNESS === 'true'
                    ? { buildDir: resolve(__dirname, '.nuxt-e2e-tool-cards') }
                    : {}),
    ...(macServerBuild ? { buildDir: resolve(__dirname, 'desktop/stage/nuxt') } : {}),
    app: {
        head: {
            // Establish Tailwind's cascade before theme utilities or icon CSS
            // introduce individual layers, including during SSR hydration.
            style: [{
                key: 'or3-css-layer-order',
                innerHTML: '@layer properties, theme, base, components, utilities;',
                tagPriority: -30,
            }],
            script: [hostEsmFacadeImportMapScript()],
            link: [
                {
                    key: 'site-favicon',
                    rel: 'icon',
                    href: or3Config.site.faviconUrl || '/favicon.ico',
                },
                {
                    rel: 'apple-touch-icon',
                    sizes: '180x180',
                    href: '/logos/apple-touch-icon.png',
                },
            ],
        },
    },
    alias: {
        ...pluginSdkSourceAliases,
        types: resolve(__dirname, './types'),
        '~/types': resolve(__dirname, './types'),
        '~~/shared': resolve(__dirname, './shared'),
    },
    // Disable SSR for test pages to avoid hydration mismatches
    routeRules: {
        '/_tests/**': { ssr: false },
        ...(process.env.NODE_ENV !== 'production' && process.env.OR3_CHAT_TOOLS_TEST_HARNESS === 'true'
            ? { '/__or3-chat-tools-test': { ssr: false } }
            : {}),
        ...(process.env.NODE_ENV !== 'production' && process.env.OR3_CHAT_TOOLS_CLOUD_TEST_HARNESS === 'true'
            ? { '/__or3-cloud-tools-test': { ssr: false } }
            : {}),
        ...(process.env.NODE_ENV !== 'production' && process.env.OR3_TOOL_CARDS_TEST_HARNESS === 'true'
            ? {'/__or3-tool-cards-test':{ssr:false}}
            : {}),
        // Renderer harness for the portable Tasks plugin. The page itself
        // refuses to render outside development, so this never ships.
        '/__tasks-preview': { ssr: false },
        ...(isScrollTestHarnessEnabled
            ? { '/__or3-scroll-test': { ssr: false } }
            : {}),
        ...(isProductionJourneyTestHarnessEnabled
            ? {
                  '/__or3-chat-journey-test': { ssr: false },
                  '/__or3-projects-journey': { ssr: false },
                  '/__or3-document-journey-test': { ssr: false },
                  '/__or3-mobile-auth-test': { ssr: false },
                  '/__or3-restart-continuity': { ssr: false },
              }
            : {}),
    },
    compatibilityDate: '2025-07-15',
    runtimeConfig: {
        shutdownTimeoutMs: Number(env.OR3_SHUTDOWN_TIMEOUT_MS || 15_000),
        // The secret our own iroh relay sends (deploy/agent-relay). Set NUXT_AGENT_RELAY_TOKEN when the
        // server starts, so it is never baked into a build. Empty: the admission route does not exist.
        agentRelayToken: '',
        // Shown to OR3's Mac app by /api/server-info.
        or3Version,
        ...applicationPlan.runtimeConfig,
        public: {
            ...applicationPlan.runtimeConfig.public,
            // Our own relay for linked devices (deploy/agent-relay), set with NUXT_PUBLIC_AGENT_RELAY_URL.
            // Empty: whatever was set up in Admin, Features. `development` uses iroh's free public relays.
            agentRelayUrl: '',
            remoteAccessOrigin: process.env.OR3_REMOTE_ACCESS_ORIGIN || '',
            clearWorkspaceOnLogout: false,
            gzipRequests: true,
            syncFairLimits: false,
            errorDiagnosticsEnabled: process.env.NUXT_PUBLIC_ERROR_DIAGNOSTICS_ENABLED === 'true',
            errorReportingEnabled: process.env.NUXT_PUBLIC_ERROR_REPORTING_ENABLED === 'true',
            operatorPolicy: operator.publicPolicy,
            chatToolIterations: Number(env.OR3_CHAT_TOOL_ITERATIONS ?? 0),
            chatGeneratedImages: Number(env.OR3_CHAT_GENERATED_IMAGES ?? 6),
            devTools:
                process.env.NODE_ENV !== 'production' &&
                process.env.OR3_DEV_TOOLS === 'true',
            toolCardsTestHarness:
                process.env.NODE_ENV !== 'production' &&
                process.env.OR3_TOOL_CARDS_TEST_HARNESS === 'true',
        },
    },
    experimental: {
        defaults: {
            nuxtLink: {
                prefetchOn: { interaction: true, visibility: false },
            },
        },
    },
    devtools: {
        // The DevTools overlay intercepts pointer input in small E2E viewports.
        enabled: process.env.NODE_ENV !== 'production'
            && process.env.OR3_PRODUCTION_JOURNEY_TEST_HARNESS !== 'true'
            && process.env.OR3_TOOL_CARDS_TEST_HARNESS !== 'true'
            && process.env.OR3_WORKSPACE_CHAT_HOME_E2E !== 'true'
            && process.env.OR3_WORKSPACE_CLOUD_E2E !== 'true',
        // Vite Inspect retains resolution and transform history across HMR.
        // Keep the DevTools UI available without the unbounded inspector state.
        viteInspect: false,
        timeline: {
            enabled: false,
        },
    },
    modules: [
        './modules/plugin-runtime-catalog',
        ...(shouldLoadCloudProviderModules && process.env.OR3_HOSTED_BILLING_ENABLED === 'true'
            ? ['./packages/hosted-billing/module'] : []),
        '@nuxt/ui',
        '@nuxt/fonts',
        '@vite-pwa/nuxt',
        ...applicationPlan.modules,
        ...(effectiveSsrAuthEnabled && effectiveStorageEnabled && effectiveSyncEnabled &&
            or3CloudConfig.sync.provider === 'sqlite' && or3CloudConfig.storage.provider === 's3' &&
            !isStaticGenerateBuild ? ['./packages/versioned-storage/module'] : []),
    ],
    // Use the "app" folder as the source directory (where app.vue, pages/, layouts/, etc. live)
    srcDir: 'app',
    // Linked provider packages (or3-provider-*) are file-level symlinks.
    // preserveSymlinks prevents TypeScript from resolving them to their real
    // paths outside the project root, which would break module resolution.
    typescript: {
            tsConfig: {
                compilerOptions: {
                    preserveSymlinks: true,
                },
            },
        },
    ui: {
        experimental: { componentDetection: ['Modal', 'DropdownMenu', 'Popover', 'Toast', 'Toaster'] },
    },
    // Load Tailwind + theme variables globally
    css: ['~/assets/css/fonts.css', '~/assets/css/main.css'],
    postcss: {
        plugins: { [resolve(__dirname, 'plugins/postcss-touch-hover.mjs')]: {} },
    },
    // Use the same preference as the theme runtime in Nuxt's pre-paint script.
    colorMode: {
        storageKey: 'theme',
    },
    icon: {
        serverBundle: {
            // Only bundle the iconify collections we actually use
            // (pixelarticons and pixel = retro theme tokens, tabler/lucide/carbon = inline
            // prefixes, heroicons = admin controls, simple-icons = provider brand logos).
            // Theme-shipped subsets (e.g. Blank's Solar, Material's Symbols)
            // are discovered from app/theme/*/icon-collection.ts below.
            collections: [
                'pixelarticons',
                'pixel',
                'lucide',
                'carbon',
                'heroicons',
                'tabler',
                'simple-icons',
            ],
        },
        customCollections: customIconCollections,
        clientBundle: {
            // Theme custom icon collections (blank-solar, glass, m3-symbols)
            // and theme token icon sets load lazily per active theme from
            // modules/theme-assets.ts so inactive themes never bloat startup.
            includeCustomCollections: false,
            // Bundle literal icon names from app templates and registries so
            // menus, dialogs and pickers render their icons in the first frame
            // instead of waiting on /api/_nuxt_icon.
            scan: {
                globInclude: ['app/**/*.{vue,ts}', 'shared/workspace-templates/schema.ts'],
                globExclude: [
                    'node_modules',
                    'dist',
                    '**/__tests__/**',
                    '**/*.test.ts',
                    '**/*.spec.ts',
                    '.*',
                    'app/theme/*/icons.config.ts',
                    'app/theme/*/icon-collection.ts',
                    'app/theme/*/theme.ts',
                ],
                // Lucide names render as theme icons; theme-owned icon sets
                // load lazily with their active theme chunk.
                ignoreCollections: ['lucide', 'blank-solar', 'glass', 'm3-symbols'],
            },
            sizeLimitKb: 640,
            // Keep DEFAULT_ICONS available globally as the fallback set; each
            // theme's own icons bundle inside its lazy theme-<name> chunk.
            icons: clientBundleIconNames([
                ...Object.values(DEFAULT_ICONS),
            ], customIconCollections),
        },
    },
    // Nuxt UI registers this module as a dependency. Keep its resolver local so
    // production builds cannot block on external font services.
    fonts: {
        provider: 'local',
        // These faces already ship with their stylesheets. Looking them up
        // again by family name in public/ produces a warning per CSS module.
        families: [
            // app/assets/css/fonts.css
            { name: 'IBM Plex Sans', provider: 'none' },
            { name: 'Press Start 2P', provider: 'none' },
            { name: 'VT323', provider: 'none' },
            { name: 'OR3 Lock Hand', provider: 'none' },
            // Fontless reads the KaTeX font shorthand as a single family name.
            { name: 'normal 1.21em KaTeX_Main', provider: 'none' },
        ],
    },
    nitro: {
        experimental: {
            websocket: shouldLoadCloudProviderModules && !macServerBuild &&
                process.env.OR3_HOSTED_BILLING_ENABLED === 'true' && process.env.OR3_REMOTE_ACCESS_SHARED_STAGING === 'true',
        },
        handlers: isStaticGenerateBuild ? [] : [
            { route: '/.well-known/oauth-protected-resource/api/mcp', handler: '~~/server/mcp/discovery' },
            { route: '/.well-known/oauth-authorization-server/api/mcp-issuer', handler: '~~/server/mcp/discovery' },
        ],
        replace: { __OR3_BUILD_POLICY__: JSON.stringify({ ...operator.publicPolicy, ...operator.privatePolicy }) },
        hooks: {
            'build:before'(nitro) {
                // The Mac launcher owns its TLS listener, port reservation and shutdown.
                if (macServerBuild && nitro.options.preset === 'node-server')
                    nitro.options.entry = resolve(__dirname, 'desktop/local-server-entry.mjs');
                const worker = nitro.options.exportConditions?.includes('workerd') === true;
                if (worker) {
                    // Nitro sets this binding on fetch. Its startup plugins also read config before the first request.
                    nitro.options.virtual['#or3-worker-env'] = "import { env } from 'cloudflare:workers'; globalThis.__env__ ??= env; export { env };";
                }
                nitro.options.unenv.push({ inject: {
                    __or3DeploymentCredentials: [runtimeCredentials, 'applyDeploymentCredentials'],
                    __or3DeploymentEnv: [worker ? '#or3-worker-env' : 'node:process', 'env'],
                } });
                // Nitro inlines this expression once, then applies its own NITRO_/NUXT_
                // overrides. Strip even module-supplied credentials before serializing.
                nitro.options.replace['process.env.RUNTIME_CONFIG'] = () => {
                    const defaults = applyDeploymentCredentials(nitro.options.runtimeConfig, {});
                    return `__or3DeploymentCredentials(${JSON.stringify(defaults)}, __or3DeploymentEnv)`;
                };
            },
            'prerender:generate'(route, nitro) {
                if (isStaticGenerateBuild || route.route !== pwaOfflineShell || route.error || route.contents?.trim()) return;
                if (!offlineClientManifest) throw new Error('Nuxt client manifest unavailable for offline shell.');
                // Some Nuxt/Nitro versions return an empty document for this
                // reserved route. A 200 response alone must not be precached.
                const { public: publicConfig, app } = nitro.options.runtimeConfig;
                // The color-mode module installs this browser bootstrap via
                // Nitro's HTML render hook. Reuse that exact script in the
                // neutral fallback so startup honors user/system appearance.
                const colorMode = nitro.options.virtual['#color-mode-options'];
                const prefix = 'export const script = ';
                if (typeof colorMode !== 'string' || !colorMode.startsWith(prefix)) {
                    throw new Error('Color-mode bootstrap unavailable for offline shell.');
                }
                const colorModeScript: unknown = JSON.parse(colorMode.slice(prefix.length));
                if (typeof colorModeScript !== 'string' || !colorModeScript.trim()) {
                    throw new Error('Invalid color-mode bootstrap for offline shell.');
                }
                route.contents = renderOfflineShell(offlineClientManifest, { public: publicConfig, app }, HOST_ESM_FACADE_IMPORTS, colorModeScript);
            },
        },
        // Supported server runtimes (Node 24/Bun) can await provider backend
        // verification during module initialization before accepting requests.
        esbuild: { options: { target: 'es2022' } },
        plugins: [
            ...(process.env.NODE_ENV !== 'production' && process.env.OR3_ADMIN_AUTH_E2E_HARNESS === 'true' && process.env.OR3_E2E_INVITE_EMAIL === '1'
                ? [resolve(__dirname, 'tests/e2e/fixtures/invite-email.ts')] : []),
            ...(process.env.NODE_ENV !== 'production' && process.env.OR3_CHAT_TOOLS_CLOUD_TEST_HARNESS === 'true'
                ? [resolve(__dirname, 'tests/e2e/fixtures/chat-tools-server.ts')] : []),
            ...(process.env.OR3_PRODUCTION_JOURNEY_TEST_HARNESS === 'true' && process.env.OR3_RESTART_E2E === 'true'
                ? [resolve(__dirname, 'tests/e2e/fixtures/RestartLifecycleServer.ts')] : []),
        ],
        alias: {
            ...pluginSdkSourceAliases,
        },
        // Emit precompressed variants for the self-hosted Node server while
        // keeping the original assets for hosts that do their own compression.
        compressPublicAssets: true,
        // Local native runtimes resolve their binding dynamically at runtime.
        // Trace only the selected runtime so Bun and D1 builds stay native-free.
        externals: {
            // Nitro's production package tracing can flatten incompatible
            // transitive packages into the server output. Bundle Dexie so SSR
            // retains its ESM named exports, and bundle Unhead so Nuxt's v3
            // renderer cannot be paired with Nuxt UI's transitive v2 runtime.
            inline: ['dexie', 'unhead'],
            traceInclude: sqliteNativeTraceIncludes,
        },
        // Server tsconfig needs preserveSymlinks for file:-linked provider packages.
        typescript: {
            tsConfig: {
                compilerOptions: {
                    // Shared chat and SDK declarations refer to MouseEvent and HTMLElement.
                    lib: ['dom'],
                    preserveSymlinks: true,
                },
            },
        },
        prerender: {
            crawlLinks: false,
            // Prerendered HTML embeds the build-time public runtimeConfig, so
            // only static generation prerenders real routes. Server builds
            // render them per request (honouring NUXT_PUBLIC_* overrides) and
            // prerender just the client-only shell the service worker serves
            // when the network is down.
            routes: isStaticGenerateBuild
                ? ['/', '/openrouter-callback', '/documentation']
                : [pwaOfflineShell],
        },
        routeRules: {
            '/openrouter-callback': {
                headers: { 'cache-control': 'no-store' },
            },
            // Hashed Nuxt chunks - immutable forever
            '/_nuxt/**': {
                headers: {
                    'cache-control': 'public,max-age=31536000,immutable',
                },
            },
            // Font files - immutable forever
            '/_fonts/**': {
                headers: {
                    'cache-control': 'public,max-age=31536000,immutable',
                },
            },
            // Theme selector CSS is unhashed but versioned by build ID.
            '/themes/**': {
                headers: {
                    'cache-control': 'public,max-age=0,must-revalidate',
                },
            },
            '/manifest.webmanifest': {
                headers: {
                    'cache-control':
                        'public,max-age=86400,stale-while-revalidate=604800',
                },
            },
            // Unhashed images and icons. Nitro route rules match path
            // prefixes, not extensions, so list the folders and top-level files.
            ...publicImageCacheRules(),
        },
    },
    // PWA configuration
    pwa: {
        // Download updates automatically, then let existing tabs finish on their
        // own manifest. No forced reload while editing or importing lazy features.
        registerType: 'prompt',
        // Keep development sessions free of service worker caches
        devOptions: {
            enabled: false,
            suppressWarnings: true,
        },
        // Expose $pwa and intercept install prompt
        client: {
            installPrompt: true,
            registerPlugin: true,
            periodicSyncForUpdates: 60 * 60, // Check every 1 hour (reduced from 12 hours for faster updates)
        },
        swType: 'classic',
        maximumFileSizeToCacheInBytes: 4 * 1024 * 1024,
        generateSW: {
            // Limit parallel installation to the same eight requests as the former Workbox patch.
            parallel: { enabled: true, concurrency: 8 },
            skipWaiting: false, // activate after the last controlled client closes
            clientsClaim: true, // control pages right away
            cleanupOutdatedCaches: true,
            // Only static payloads and versioned theme stylesheets have query aliases.
            ...(isStaticGenerateBuild && { urlManipulation: staticPayloadAliases }),
            ignoreURLParametersMatching: [/^v$/],
            // Never serve the generic SPA fallback for these routes.
            // /openrouter-callback uses a dedicated runtime rule below with
            // a precache fallback to the prerendered callback HTML.
            navigateFallbackDenylist: [
                /\/openrouter-callback(?:[?/].*)?$/,
                /\/streamsaver(?:\/.*)?$/,
            ],
            // Explicitly set null for SSR builds to disable the default navigation fallback.
            navigateFallback: pwaNavigateFallback,
            // Install local features before first use. Lazy imports remain lazy
            // at execution time, including editor, search and extraction workers.
            globPatterns: [
                '**/*.{js,css,html,ico,png,svg,webp,avif,woff2}',
                '_nuxt/*.mjs',
                '_plugins/*.mjs',
                '_documentation/docmap.json',
            ],
            // Preserve the physical filename of the offline shell on Nitro.
            // The Nuxt module's default transform rewrites them to app routes.
            manifestTransforms: [
                (manifest) => ({ manifest, warnings: [] }),
            ],
            globIgnores: [
                // Skip obsolete top-level exports; keep hashed and runtime selectors offline.
                'themes/+([a-z0-9-]).css',
                'streamsaver/**',
                'sw-docs-*.js',
                'sw-bypass-streamsaver.js',
                // Imported by Vite and installed once under their hashed URLs.
                'lock-page/cloud-nest.webp',
                'lock-page/cloud-nest-*.avif',
                'lock-page/caveat-latin.woff2',
                'logos/logo-svg.svg',
                // These assets remain available online, but are not required to
                // install or operate the offline application shell.
                'screenshots/**',
                'agent-birds/**',
                'chat-artwork/*-1448.webp',
                'chat-artwork/bird-on-cloud*-960.webp',
                'chat-artwork/bird-on-cloud*-720.avif',
                'chat-artwork/bird-on-cloud*-960.avif',
                'chat-artwork/bird-on-cloud*-1280.avif',
                'lock-page/app-preview-*.webp',
                'logos/*1024.png',
                'logos/logo-512.png',
                'logos/icon-logo-svg.svg',
                'bird-on-cloud*.webp',
                'blank-chat-background.webp',
                'blank-chat-bg-dark.webp',
                'butthole-logo.webp',
                '_nuxt/builds/**',
                'logos/logo-8bit-raw.png',
                'logos/logo-xl.png',
                'logos/logo-1024.png',
                'logos/icon-logo.png',
                // The installed PWA uses the raster app icons below, not
                // these SVG sources or the legacy logo preview.
                'logos/app-icon.svg',
                'logos/app-icon-maskable.svg',
                'logos/logo-1024.webp',
            ],
            runtimeCaching: pwaRuntimeCaching(
                pwaOpenRouterCallbackFallback,
                isStaticGenerateBuild ? undefined : pwaOfflineShell,
            ),
        },
        // Web App Manifest
        manifest: {
            name: appName,
            short_name: appShortName,
            description:
                'The open, extensible AI chat platform for the people.',
            start_url: '/',
            display: 'standalone',
            background_color: '#0b0f1a',
            theme_color: '#0b0f1a',
            icons: [
                {
                    src: '/logos/app-icon-192.png',
                    sizes: '192x192',
                    type: 'image/png',
                    purpose: 'any',
                },
                {
                    src: '/logos/app-icon-512.png',
                    sizes: '512x512',
                    type: 'image/png',
                    purpose: 'any',
                },
                {
                    src: '/logos/app-icon-1024.png',
                    sizes: '1024x1024',
                    type: 'image/png',
                    purpose: 'any',
                },
                {
                    src: '/logos/app-icon-maskable-192.png',
                    sizes: '192x192',
                    type: 'image/png',
                    purpose: 'maskable',
                },
                {
                    src: '/logos/app-icon-maskable-512.png',
                    sizes: '512x512',
                    type: 'image/png',
                    purpose: 'maskable',
                },
            ],
        },
    },
    imports: {
        dirs: [
            // Scan top-level composables
            '~/composables',
            // Scan all composables within subdirectories
            // Note: Keep non-composable internals out of composables/ to avoid Nuxt auto-import collisions.
            '~/composables/**',
            // Core directory for auth and other utilities (excluding sync which uses barrel exports)
            '~/core',
            '~/core/auth',
            '~/core/auth/**',
            '~/core/hooks',
            '~/core/hooks/**',
            '~/core/theme',
            '~/core/theme/**',
        ],
    },
    vite: {
        define: { __OR3_BUILD_POLICY__: JSON.stringify(operator.publicPolicy), 'import.meta.env.OR3_STATIC_BUILD': isStaticGenerateBuild },
        // Browser harnesses can run beside a source dev server. Their different
        // config must not invalidate dependencies already loaded by its tabs.
        ...(isProductionJourneyTestHarnessEnabled
            ? { cacheDir: resolve(__dirname, 'node_modules/.cache/vite-e2e-journeys') }
            : isScrollTestHarnessEnabled
                ? { cacheDir: resolve(__dirname, 'node_modules/.cache/vite-e2e-scroll') }
                : process.env.OR3_CHAT_TOOLS_TEST_HARNESS === 'true'
                    ? { cacheDir: resolve(__dirname, 'node_modules/.cache/vite-e2e-chat-tools') }
                    : process.env.OR3_CHAT_TOOLS_CLOUD_TEST_HARNESS === 'true'
                        ? { cacheDir: resolve(__dirname, 'node_modules/.cache/vite-e2e-chat-tools-cloud') }
                        : process.env.OR3_TOOL_CARDS_TEST_HARNESS === 'true'
                            ? { cacheDir: resolve(__dirname, 'node_modules/.cache/vite-e2e-tool-cards') }
                            : {}),
        resolve: {
            // The KaTeX override coordinates older Markdown/Mermaid ranges.
            // Share that patched renderer with the root version's stylesheet.
            // These nested copies satisfy the root versions' declared ranges.
            // Share their state and helpers across Nuxt UI, Reka and Nuxt.
            // VueUse must keep each major's own shared helpers: vaul-vue still
            // uses v10 APIs that newer versions no longer export.
            dedupe: [
                'katex', '@floating-ui/core', '@floating-ui/dom',
                '@floating-ui/utils', 'ufo', 'ohash', '@shikijs/langs',
            ],
            // Use sibling source checkouts during multi-repo development, but
            // fall back to installed registry packages in generated projects
            // and deployment images where those checkouts do not exist.
            alias: [...pluginSdkViteAliases, ...localPackageAliases],
        },
        optimizeDeps: {
            // These packages are reached through lazy theme/editor/search components
            // and extraction workers. Without an explicit include Vite discovers them
            // after the browser has already requested those chunks, then
            // invalidates the generated URLs while re-optimizing. The 504
            // responses make Vue's async ChatInput component fail fatally on
            // a cold dev-server start.
            include: [
                '@cfworker/json-schema',
                '@noble/hashes/hmac.js',
                '@noble/hashes/sha2.js',
                '@noble/hashes/utils.js',
                '@openrouter/sdk',
                '@openrouter/sdk/models/errors',
                '@openrouter/sdk/lib/http.js',
                '@openrouter/sdk/sdk/models.js',
                '@orama/orama',
                '@shikijs/langs/bash',
                '@shikijs/langs/css',
                '@shikijs/langs/diff',
                '@shikijs/langs/go',
                '@shikijs/langs/html',
                '@shikijs/langs/javascript',
                '@shikijs/langs/json',
                '@shikijs/langs/jsx',
                '@shikijs/langs/markdown',
                '@shikijs/langs/python',
                '@shikijs/langs/rust',
                '@shikijs/langs/shellscript',
                '@shikijs/langs/tsx',
                '@shikijs/langs/typescript',
                '@shikijs/langs/vue',
                '@shikijs/langs/yaml',
                '@tiptap/core',
                '@tiptap/extension-list',
                '@tiptap/extension-mention',
                '@tiptap/extension-table',
                '@tiptap/extensions/placeholder',
                '@tiptap/pm/commands',
                '@tiptap/pm/history',
                '@tiptap/pm/keymap',
                '@tiptap/pm/model',
                '@tiptap/pm/state',
                '@tiptap/pm/view',
                '@tiptap/starter-kit',
                '@tiptap/suggestion',
                '@tiptap/vue-3',
                '@tiptap/vue-3/menus',
                '@vue/devtools-kit',
                '@vueuse/core',
                'ajv',
                'ajv/dist/2020.js',
                'dexie',
                'dexie-export-import',
                'fflate',
                'hast-util-to-html',
                'lru-cache',
                'mammoth',
                ...(localPackageAliases.length ? [] : ['or3-scroll']),
                'pdfjs-dist',
                'rehype-katex',
                'reka-ui',
                'remark-gfm',
                'remark-math',
                'remark-parse',
                'remark-rehype',
                'semver',
                'spark-md5',
                'streamdown-vue',
                'streamdown-vue/shiki',
                'streamsaver',
                'tailwind-merge',
                'tiptap-markdown',
                'unified',
                'zod',
            ],
            exclude: localPackageAliases.length ? ['or3-scroll'] : [],
        },
        server: {
            fs: {
                allow: [resolve(__dirname, '..')],
                // Profile databases and credentials must never be served through
                // Vite's /@fs route, even when they sit inside its allow tree.
                deny: [
                    '.env', '.env.*', '*.{crt,pem,key,p12,pfx,cer,der}',
                    '.npmrc', '.yarnrc.yml', '**/.git/**',
                    '.or3-initial-credentials', '**/.or3/**', '**/.or3-plugin-dev/**',
                ],
            },
        },
        plugins: [
            agentLinkWasmPlugin(),
            stripBrokenOpenRouterSourcemapsPlugin(),
            mermaidFramePlugin(),
            unwrapColorMixPlugin(),
            omitEmptyStyleDependencies,
            stagedEntry,
            compactGeneratedDataPlugin(),
            compactClientChunksPlugin(),
        ],
        worker: {
            format: 'es',
            plugins: () => [{
                // The page posts grammars to the highlight worker; do not ship a second copy.
                name: 'or3:worker-shared-grammars',
                enforce: 'pre' as const,
                resolveId: (id: string) => /^@shikijs\/langs\//.test(id) ? '\0or3-shared-grammar' : null,
                load: (id: string) => id === '\0or3-shared-grammar' ? 'export default [];' : null,
            }, compactGeneratedDataPlugin(), compactClientChunksPlugin()],
        },
        build: {
            rolldownOptions: {
                // Nitro bundles shared source externals in the next stage. Keep
                // their absolute IDs: relative paths derived from the app entry
                // root do not resolve from .nuxt/dist/server in clean builds.
                makeAbsoluteExternalsRelative: false,
                output: { codeSplitting: { groups: [] } },
            },
        },
    },
    // Exclude test artifacts & example plugins from scanning and server bundle (saves build time & size)
    ignore: [
        '**/*.test.*',
        '**/__tests__/**',
        'tests/**',
        ...(isStaticGenerateBuild ? [
            'server/api/mcp.ts',
            'server/api/mcp-issuer/**',
            'server/api/agents/cloud/**',
            'server/plugins/mcp.ts',
            'server/routes/or3/tool-card-frame/**',
            'server/routes/or3/home-widget-frame.get.ts',
            'server/routes/or3/tool-card-probe.get.ts',
        ] : []),
        // Example plugins and test pages (dev only); keep them out of production build
        ...(process.env.NODE_ENV === 'production'
            ? [
                  'app/plugins/examples/**',
                  'app/pages/_tests/**',
                  'app/pages/tests/**',
                  'app/pages/_test.vue',
              ]
            : []),
        // Note: Admin pages are no longer excluded based on ssrAuthEnabled.
        // The new super admin feature uses JWT-based authentication and is gated
        // at runtime via isAdminEnabled() check in server/middleware/admin-gate.ts.
    ].filter(Boolean) as string[],
    hooks: {
        'imports:extend': filterPortableClientReexport,
        // Nuxt adds these globs even for server builds without payloads and
        // when update metadata is explicitly excluded. Keep strict matching
        // for the actual offline assets.
        'pwa:beforeBuildServiceWorker'({ generateSW }) {
            if (!generateSW?.globPatterns) return;
            generateSW.globPatterns = generateSW.globPatterns.filter(pattern =>
                pattern !== '_nuxt/builds/**/*.json' &&
                (isStaticGenerateBuild || pattern !== '**/_payload.json'),
            );
        },
        // Register after the PWA module. Workbox 8 no longer takes importScripts.
        // StreamSaver must see fetch events before Workbox registers its routes.
        'modules:done'() {
            const nuxt = useNuxt();
            if (nuxt.options.dev) return;
            nuxt.hook('nitro:build:public-assets', (nitro) => {
                const worker = join(nitro.options.output.publicDir, 'sw.js');
                const imports = `importScripts("/${docsIndex.filename}", "/sw-bypass-streamsaver.js");\n`;
                writeFileSync(worker, imports + readFileSync(worker, 'utf8'));
            });
        },
        // Nuxt cleans its build directory after nitro:init. Emit this worker
        // dependency into the final assets after copying, for both presets.
        'nitro:build:public-assets'(nitro) {
            const index = join(nitro.options.output.publicDir, docsIndex.filename);
            writeFileSync(index, docsIndex.source);
            if (nitro.options.compressPublicAssets) {
                writeFileSync(index + '.br', brotliCompressSync(docsIndex.source));
                writeFileSync(index + '.gz', gzipSync(docsIndex.source));
            }
        },
        'nitro:init'(nitro) {
            const paths = credentialPaths();
            if (!paths.length) return;
            // Public assets are copied and served independently of Vite's fs.deny.
            const roots = [resolve(__dirname, 'public'), nitro.options.output.publicDir, ...nitro.options.publicAssets.map(asset => asset.dir)];
            for (const root of roots) {
                for (const dir of [resolve(root), canonicalAssetPath(resolve(root))]) {
                    if (paths.some(path => path === dir || path.startsWith(dir.endsWith(sep) ? dir : dir + sep)))
                        throw new Error('[or3-config] Keep the vault token file and credential database outside public assets and their output directory.');
                }
            }
        },
        'vite:extendConfig'(config, { isClient }) {
            const paths = credentialPaths();
            if (paths.length) {
                const fs = config.server?.fs;
                const deny = [...(fs?.deny ?? []), ...paths.map(path => path.replace(/[\\*?[\]{}()|]/g, '\\$&'))];
                Object.assign(config, { server: { ...config.server, fs: { ...fs, deny } } });
            }
            // Scope IDs are repeated in thousands of selectors. Both renderers
            // must derive the same IDs independent of module traversal order.
            // Only shorten local components. Keep Vue's IDs for HMR and packages.
            if (config.build && config.mode !== 'development') {
                const app = resolve(__dirname, 'app');
                const ids = new Map(readdirSync(app, { recursive: true, encoding: 'utf8' })
                    .filter(file => file.endsWith('.vue')).sort()
                    .map((file, index) => [resolve(app, file), index.toString(36)]));
                const root = config.root ?? app;
                const vue: NonNullable<typeof config.vue> = { ...config.vue };
                vue.features = {
                    ...vue.features,
                    componentIdGenerator: (file, source, production, hash) =>
                        production ? ids.get(resolve(root, file)) ?? hash(file + source) : hash(file),
                };
                Object.assign(config, { vue });
            }
            if (!isClient) return;
            clientAssetsDir = resolve(config.root ?? __dirname, config.build?.outDir ?? '', config.build?.assetsDir ?? '');
            // Nuxt UI requests server transpilation for Reka. Nuxt also turns
            // that into a client optimizer exclusion, causing hundreds of
            // startup requests for its already-compiled ESM. Keep SSR handling
            // intact while allowing the explicit client prebundle above.
            if (config.optimizeDeps?.exclude) {
                config.optimizeDeps.exclude = config.optimizeDeps.exclude.filter(
                    (dependency) => dependency !== 'reka-ui',
                );
            }
            // Terser folds more emitted expressions; Oxc then prints the result
            // compactly (notably tokenizer tables). Keep compression bounded.
            const output = config.build?.rolldownOptions?.output;
            if (!output || Array.isArray(output)) return;
            const splitting = output.codeSplitting;
            if (!splitting || typeof splitting !== 'object') return;
            // Reduce tiny startup requests without merging optional feature roots.
            // Clone the client output: mutating it also changes Nuxt's SSR config.
            Object.assign(config, { build: {
                ...config.build,
                // Let the browser fetch each font only when its glyphs are
                // needed. Workbox already caches the emitted WOFF2 files.
                assetsInlineLimit: (file: string) => /\.woff2$/i.test(file) ? false : undefined,
                minify: 'terser',
                terserOptions: { maxWorkers: 2, compress: { passes: 2 } },
                rolldownOptions: {
                    ...config.build?.rolldownOptions,
                    input: {
                        ...config.build?.rolldownOptions?.input as Record<string, string>,
                        ...Object.fromEntries(bootStages.map(name => [name, fileURLToPath(new URL(`./app/boot/${name}.ts`, import.meta.url))])),
                    },
                    output: {
                        ...output,
                        strictExecutionOrder: true,
                        assetFileNames(asset: import('rolldown').PreRenderedAsset) {
                            for (const id of asset.originalFileNames ?? []) {
                                const theme = /(?:^|\/)theme\/([a-z][a-z0-9-]*)\/styles\.css$/.exec(id.replaceAll('\\', '/'));
                                if (theme) return `themes/${theme[1]}.[hash].css`;
                            }
                            return typeof output.assetFileNames === 'function'
                                ? output.assetFileNames(asset)
                                : output.assetFileNames ?? '_nuxt/[name].[hash][extname]';
                        },
                        codeSplitting: {
                            ...splitting,
                            groups: [
                                ...(splitting.groups ?? []),
                                // Keep the frame's code out of the page startup group.
                                // Dependencies used by both entries can still be shared.
                                {
                                    name: 'mermaid-measurement',
                                    test: /\/app\/utils\/markdown\/mermaid-frame\.mjs$/,
                                    entriesAware: true,
                                },
                                // Sizes are measured before minification. Smaller
                                // limits split startup into many serial requests;
                                // this keeps the first paint's code in a few
                                // chunks, far below the per-chunk budget once
                                // minified. (A group's minSize drops the whole
                                // group when it is smaller; it does not merge
                                // small splits, so it is not used here.)
                                { name: 'startup', tags: ['$initial'], maxSize: 2_000_000 },
                                // Every theme uses these helpers. In particular,
                                // defineTheme's validator imports chat-empty-state,
                                // also used by PageShell. If the shell claims it
                                // first, even the sign-in theme imports all of chat.
                                {
                                    name: 'shared-theme-helpers',
                                    test: /\/app\/theme\/_shared\/(?:define-theme|selector-styles|control-recipes)\.ts$/,
                                },
                                {
                                    name: 'toast-ui',
                                    test: (id: string) => /\/reka-ui\/dist\/Toast\/|\/@nuxt\/ui\/dist\/runtime\/components\/Toast\.vue|ui(?:\/|%2F)toast\.ts$/.test(id.replaceAll('\\', '/')),
                                    includeDependenciesRecursively: false,
                                },
                                {
                                    name: 'sync-runtime',
                                    test: (id: string) => /\/app\/core\/sync\/(?:snapshot-applier|sync-provider-registry|outbox-queue)\.ts$|\/app\/utils\/(?:db\/live-query-retry|compress-json)\.ts$|\/nuxt\/dist\/app\/compat\/interval\.js$/.test(id.replaceAll('\\', '/')),
                                    includeDependenciesRecursively: false,
                                },
                                {
                                    name: 'host-frame',
                                    test: (id: string) => /\/portable-frame-document\.ts$|\/zod\/v4\/classic\/iso\.js$/.test(id.replaceAll('\\', '/')),
                                    includeDependenciesRecursively: false,
                                },
                                {
                                    name: 'shell-utils',
                                    test: (id: string) => /\/app\/composables\/(?:core\/(?:useResponsiveState|useCachedViewActivity)|ui\/themeOverrideProps)\.ts$|\/app\/utils\/(?:motion|keyboard-shortcuts)\.ts$|\/@nuxt\/ui\/dist\/runtime\/components\/Slideover\.vue|ui(?:\/|%2F)slideover\.ts$/.test(id.replaceAll('\\', '/')),
                                    includeDependenciesRecursively: false,
                                },
                                {
                                    // A group also captures its roots' dependencies.
                                    // Claim the sign-in page's dependencies before the
                                    // chat shell does, so signing in never downloads
                                    // the shell. The shell imports the shared modules
                                    // from this chunk instead.
                                    name: 'lock-page',
                                    test: (id: string) => {
                                        const path = id.replaceAll('\\', '/');
                                        return path.includes('/app/pages/welcome.vue') ||
                                            path.includes('/app/components/lock-page/') ||
                                            /\/[A-Za-z]+LockPage(?:\.client)?\.vue/.test(path) ||
                                            // Provider UI plugins import their sidebar
                                            // button at startup on every page; from
                                            // here it arrives with the page's code
                                            // instead of a serial request.
                                            /\/SidebarAuthButton[A-Za-z]*(?:\.client)?\.vue/.test(path);
                                    },
                                },
                                {
                                    name: 'chat-shell',
                                    test: (id: string) => /\/app\/(?:components\/(?:PageShell|sidebar\/SideMobileBottomNav)|pages\/chat\/\[\[id\]\])\.vue/.test(id.replaceAll('\\', '/')),
                                    maxSize: 2_000_000,
                                },
                                {
                                    // Reuse component CSS across workspace tabs. Keep landing,
                                    // documentation and theme styles independently loadable.
                                    name: 'workspace-styles',
                                    test: (id: string) => /\/app\/(?:components|utils|pages)\/(?!lock-page\/|documentation\/|workspace-tabs\/).*\.vue\?.*type=style/.test(id.replaceAll('\\', '/')),
                                    includeDependenciesRecursively: false,
                                },
                                {
                                    // A theme's definition and icons
                                    // are requested in sequence during activation.
                                    // Keep them together without pulling replacement
                                    // components or stylesheet/font assets into it.
                                    debugName: 'theme-assets',
                                    name: (id: string) => {
                                        let decoded = id;
                                        try { decoded = decodeURIComponent(id); } catch {}
                                        const normalized = decoded.replaceAll('\\', '/');
                                        const match = normalized.match(
                                            /\/app\/theme\/([^/]+)\/(?:theme\.ts|icons\.config\.ts|app\.config\.ts)$/,
                                        );
                                        if (match && match[1] !== '_shared') {
                                            return `theme-${match[1]}`;
                                        }
                                        const iconBundleMatch = normalized.match(
                                            /\/or3\/theme-icons\/([^/]+)\.mjs$/,
                                        );
                                        if (iconBundleMatch && iconBundleMatch[1] !== 'index' && iconBundleMatch[1] !== 'shared') {
                                            return `theme-${iconBundleMatch[1]}`;
                                        }
                                        return null;
                                    },
                                    maxSize: 500_000,
                                },
                                // Coalesce internal splits inside each lazy feature without
                                // pulling in dependencies owned by other routes.
                                {
                                    debugName: 'feature-modules',
                                    entriesAware: true,
                                    entriesAwareMergeThreshold: 20_000,
                                    includeDependenciesRecursively: false,
                                    name(id: string) {
                                        const path = id.replaceAll('\\', '/');
                                        if (path.includes('/node_modules/@mermaid-js/parser/')) return 'diagram-parser';
                                        if (path.includes('/node_modules/mermaid/dist/chunks/')) return 'diagram-renderers';
                                        if (path.includes('/node_modules/reka-ui/')) return 'ui-controls';
                                        if (path.includes('/packages/plugin-sdk/src/')) return 'plugin-sdk';
                                        const feature = path.match(/\/app\/(?:pages|components|composables|utils|core)\/(admin|agents|dashboard|marketplace|shop|search|connectors|documents|or-media|plugins|files|sidebar|projects|chat)\//);
                                        if (feature) return 'feature-' + feature[1];
                                        if (path.includes('/shared/plugins/')) return 'plugin-contracts';
                                        if (path.includes('/shared/chat/')) return 'chat-contracts';
                                        return null;
                                    },
                                    maxSize: 1_200_000,
                                },
                            ],
                        },
                    },
                },
            } });
        },
        'build:manifest'(manifest) {
            offlineClientManifest = manifest;
            // Dynamic imports still load on navigation and NuxtLink keeps its
            // interaction prefetch. Avoid fetching every possible route from
            // SSR-generated <link rel="prefetch"> tags during initial load.
            // Circular imports between split chunks can leave a sibling out
            // of the renderer's precomputed dependencies. Include the whole
            // initial group and restore the SSR keys for manual page groups.
            const groupKeys = (name: string) => Object.keys(manifest).filter(key => manifest[key]?.name === name);
            const startup = groupKeys('startup');
            for (const entry of Object.values(manifest)) {
                if (entry.isEntry && entry.name === 'entry') {
                    entry.imports = [...new Set([...(entry.imports ?? []), ...startup])];
                }
            }
            const registerGroup = (name: string, key: string) => {
                const [first, ...others] = groupKeys(name);
                if (!first) return;
                const resource = manifest[first]!;
                manifest[key] ??= {
                    ...resource,
                    imports: [...new Set([...(resource.imports ?? []), ...others])],
                };
            };
            registerGroup('chat-shell', 'components/PageShell.vue');
            registerGroup('lock-page', 'pages/welcome.vue');
            for (const [key, resource] of Object.entries(manifest)) {
                if (/(?:^|\/)app\/boot\/stage-[a-z]+\.ts$|^boot\/stage-[a-z]+\.ts$/.test(key)) resource.isEntry = false;
                if (unresolved.test(key) || unresolved.test(resource.file ?? '')) {
                    delete manifest[key];
                    continue;
                }
                if (resource.assets) {
                    resource.assets = resource.assets.filter(file => !unresolved.test(file));
                }
            }
            // Theme stylesheets are URL assets: the theme plugin links only the
            // active one. A preload here fetches inactive themes too, and its
            // crossorigin mode differs from the theme link, downloading twice.
            const urlAssets = new Set(Object.values(manifest).flatMap(resource => resource.assets ?? []));
            // An empty stylesheet still costs a render-blocking request.
            const isEmptyCss = (file: string) => {
                const path = clientAssetsDir && join(clientAssetsDir, file);
                return Boolean(path && file.endsWith('.css') && existsSync(path) && !readFileSync(path, 'utf8').trim());
            };
            for (const [key, resource] of Object.entries(manifest)) {
                resource.prefetch = false;
                // This bundle starts a separate measurement document. Nuxt starts
                // every manifest entry on the page, including plugin-emitted ones.
                if (key.endsWith('/mermaid-frame.mjs') || resource.name === 'mermaid-frame') {
                    resource.isEntry = false;
                    resource.preload = false;
                }
                if (resource.file.endsWith('.css') && urlAssets.has(resource.file)) resource.preload = false;
                if (resource.css) resource.css = resource.css.filter(file => !isEmptyCss(file));
                // Plain theme modules do not register as rendered Vue components.
                // Give SSR a stable key for the selected theme's emitted chunk.
                if (resource.name?.startsWith('theme-')) {
                    manifest[`or3:theme:${resource.name.slice('theme-'.length)}`] = resource;
                }
                // Extraction runs in a worker only after an upload. Nuxt
                // otherwise modulepreloads this emitted worker on every page.
                if (/\.worker-[^/]+\.js$/.test(resource.file ?? '')) {
                    resource.preload = false;
                }
            }
        },
        'pages:extend'(pages) {
            const workspacePage = resolve(__dirname, 'app/pages/chat/[[id]].vue');
            pages.push({ name: 'or3-docs', path: '/docs/:id?', file: workspacePage });
            pages.push({ name: 'or3-home', path: '/', file: workspacePage });
            if (process.env.NODE_ENV !== 'production' && process.env.OR3_CHAT_TOOLS_CLOUD_TEST_HARNESS === 'true')
                pages.push({ name: 'or3-cloud-tools-test', path: '/__or3-cloud-tools-test',
                    file: resolve(__dirname, 'tests/e2e/fixtures/CloudToolBridgeJourney.vue') });
            if (process.env.NODE_ENV !== 'production' && process.env.OR3_CHAT_TOOLS_TEST_HARNESS === 'true')
                pages.push({ name: 'or3-chat-tools-test', path: '/__or3-chat-tools-test',
                    file: resolve(__dirname, 'tests/e2e/fixtures/ChatToolsJourney.vue') });
            if (
                process.env.NODE_ENV !== 'production' &&
                process.env.OR3_TOOL_CARDS_TEST_HARNESS === 'true'
            )
                pages.push({
                    name: 'or3-tool-cards-test',
                    path: '/__or3-tool-cards-test',
                    file: resolve(
                        __dirname,
                        'tests/e2e/fixtures/ToolCardsJourney.vue'
                    ),
                });
            if (isScrollTestHarnessEnabled) {
                pages.push({
                    name: 'or3-scroll-test-harness',
                    path: '/__or3-scroll-test',
                    file: resolve(
                        __dirname,
                        'tests/e2e/fixtures/Or3ScrollCanary.vue'
                    ),
                });
            }
            if (isProductionJourneyTestHarnessEnabled) {
                pages.push(
                    { name: 'or3-restart-continuity', path: '/__or3-restart-continuity', file: resolve(__dirname, 'tests/e2e/fixtures/RestartContinuityJourney.vue') },
                    { name: 'or3-projects-journey', path: '/__or3-projects-journey', file: resolve(__dirname, 'tests/e2e/fixtures/ProjectsJourney.vue') },
                    {
                        name: 'or3-chat-journey-test-harness',
                        path: '/__or3-chat-journey-test',
                        file: resolve(
                            __dirname,
                            'tests/e2e/fixtures/ProductionChatJourney.vue'
                        ),
                    },
                    {
                        name: 'or3-document-journey-test-harness',
                        path: '/__or3-document-journey-test',
                        file: resolve(
                            __dirname,
                            'tests/e2e/fixtures/ProductionDocumentJourney.vue'
                        ),
                    },
                    {
                        name: 'or3-mobile-auth-test-harness',
                        path: '/__or3-mobile-auth-test',
                        file: resolve(
                            __dirname,
                            'tests/e2e/fixtures/MobileAuthJourney.vue'
                        ),
                    }
                );
            }
        },
        async listen(server, listener) {
            await attachDevHttpsListener(server);
            const url =
                listener &&
                typeof (listener as { url?: unknown }).url === 'string'
                    ? (listener as { url: string }).url
                    : undefined;
            // Defer so this prints after Nuxt's own URL output.
            setTimeout(() => {
                printOr3StartupBanner({
                    appUrl: url,
                    ssrAuthEnabled: effectiveSsrAuthEnabled,
                    degradedCloud: false,
                    authProvider: or3CloudConfig.auth.provider,
                    syncEnabled: effectiveSyncEnabled,
                    syncProvider: or3CloudConfig.sync.provider,
                    storageEnabled: effectiveStorageEnabled,
                    storageProvider: or3CloudConfig.storage.provider,
                    localPackages: localPackages.selected,
                });
            }, 1200);
        },
    },
});
