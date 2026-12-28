#!/usr/bin/env bun
import { realpath, mkdtemp, readdir, readFile, writeFile, symlink, mkdir, rm, cp, lstat, chmod } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { constants, tmpdir } from 'node:os';
import { parseEnv } from 'node:util';
import { resolveQualificationProvider } from './workspace-cloud-providers';
import { prepareS3TestBucket } from './s3-test-bucket';

// Installed provider artifacts are the default. Development source overlays
// require an explicit flag and never produce an installed qualification receipt.
const sourceRoot = process.cwd();
const development = process.argv.includes('--development-providers');
const journeys = process.argv.includes('--journeys');
const writingDesk = process.argv.includes('--writing-desk');
const pro = writingDesk || process.argv.includes('--pro');
if (pro && ['--watch', '--build', '--admin', '--stripe-env', '--managed', '--s3', '--convex-local', '--convex-storage'].some(flag => process.argv.includes(flag)))
    throw new Error('--pro requires the disposable compiled Shop test profile.');
const shop = pro || process.argv.includes('--shop');
const shopAdmin = shop && process.argv.includes('--admin');
// Build once and test the small Node server. Uses far less memory than the development server.
const compiled = pro || process.argv.includes('--compiled');
const billing = shop || process.argv.includes('--billing');
const generatedWidgets = process.argv.includes('--generated-widgets');
const chatHome = generatedWidgets || process.argv.includes('--chat-home');
// Full traces of passing runs cost hundreds of MB; ask for them when needed.
const trace = `--trace=${process.env.OR3_E2E_TRACE === 'on' ? 'on' : 'retain-on-failure'}`;

// A stop signal ends the children, then unwinds the run so it removes its own
// files after it has stopped writing them.
let stoppedBy: 'SIGINT' | 'SIGTERM' | 'SIGHUP' | undefined;
const children = new Set<Bun.Subprocess>();
function throwIfStopped() {
    if (stoppedBy) throw new Error(`The run was stopped by ${stoppedBy}.`);
}
function track<T extends Bun.Subprocess>(child: T): T {
    children.add(child);
    void child.exited.then(() => children.delete(child));
    return child;
}
async function finished(child: Bun.Subprocess): Promise<number> {
    const code = await child.exited;
    throwIfStopped();
    return code;
}
const stoppedExitCode = () => 128 + constants.signals[stoppedBy!];
let childrenStopped: Promise<unknown> | undefined;
/** Signal every running child once, then wait, forcing any that stay. */
function stopChildren() {
    return childrenStopped ??= (async () => {
        const running = [...children];
        // Playwright tears its server down on SIGINT only.
        for (const child of running) child.kill('SIGINT');
        const force = setTimeout(() => { for (const child of running) child.kill('SIGKILL'); }, 20_000);
        await Promise.all(running.map(child => child.exited));
        clearTimeout(force);
    })();
}
for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) process.on(signal, () => {
    // Package runners repeat signals; the first one already started the cleanup.
    if (stoppedBy) return;
    stoppedBy = signal;
    // A closed terminal must not turn a log line into a crash during cleanup.
    process.stdout.on('error', () => {});
    process.stderr.on('error', () => {});
    void stopChildren();
    setTimeout(() => process.exit(stoppedExitCode()), 60_000).unref();
});

if (billing && chatHome) throw new Error('Select --billing, --shop or --chat-home.');
const grepIndex = process.argv.indexOf('--grep');
const grep = grepIndex < 0 ? (shopAdmin ? 'Shop admin' : null) : process.argv[grepIndex + 1];
if (grepIndex >= 0 && !grep) throw new Error('--grep requires a Playwright test pattern.');
// The shared admin suite exercises signup limits and changes saved offers.
// Run new-account journeys against their own server, SQLite files and rate
// limits. A filtered or interactive run still uses one disposable server.
if (process.argv.length === 3 && process.argv[2] === '--billing') {
    for (const pattern of ['^(?!.*@fresh-accounts)', '@fresh-accounts']) {
        const suite = track(Bun.spawn(['bun', import.meta.path, '--billing', '--grep', pattern], {
            cwd: sourceRoot, stdout: 'inherit', stderr: 'inherit',
        }));
        const result = await suite.exited;
        if (stoppedBy) process.exit(stoppedExitCode());
        if (result !== 0) process.exit(result);
    }
    process.exit(0);
}
const stripeEnvIndex = process.argv.indexOf('--stripe-env');
const stripeEnv = stripeEnvIndex < 0 ? null : parseEnv(await readFile(resolve(process.argv[stripeEnvIndex + 1] || ''), 'utf8'));
if (stripeEnv && (!billing ||
    !/^(sk|rk)_test_/.test(stripeEnv.OR3_BILLING_STRIPE_SECRET_KEY ?? '') ||
    !stripeEnv.OR3_BILLING_STRIPE_WEBHOOK_SECRET?.startsWith('whsec_') ||
    !stripeEnv.OR3_BILLING_STRIPE_PRICE_ID?.startsWith('price_'))) {
    throw new Error('--stripe-env requires --billing and a private test-mode Stripe configuration.');
}
const convexIndex = process.argv.indexOf('--convex-local');
const convex = convexIndex < 0 ? null : await Bun.file(join(process.argv[convexIndex + 1]!, 'sandbox.json')).json() as { root: string; url: string; adminKey: string };
if (convex && (!convex.root.startsWith(join(tmpdir(), 'or3-files-convex-')) || new URL(convex.url).hostname !== '127.0.0.1')) {
    throw new Error('Convex qualification requires the disposable loopback sandbox.');
}
const storageProvider = process.argv.includes('--s3') ? 's3' : process.argv.includes('--convex-storage') ? 'convex' : 'fs';
if (storageProvider === 'convex' && !convex) throw new Error('--convex-storage requires --convex-local.');
const syncPackage = await resolveQualificationProvider(sourceRoot, convex ? 'or3-provider-convex' : 'or3-provider-sqlite', development);
const storagePackage = storageProvider === 'convex' ? syncPackage : await resolveQualificationProvider(sourceRoot, storageProvider === 's3' ? 'or3-provider-s3' : 'or3-provider-fs', development);
const providers = [syncPackage, ...(storagePackage === syncPackage ? [] : [storagePackage])];
if (convex && (convex as { provider?: typeof syncPackage }).provider?.mode !== syncPackage.mode)
    throw new Error('Convex sandbox template and app provider qualification modes must match. Recreate the sandbox in the selected mode.');
let registry: { origin: string; releaseKeys: string; stop(): unknown } | undefined;
let connectorService: { url: URL; stop(force: boolean): unknown } | undefined;
let bucket: Awaited<ReturnType<typeof prepareS3TestBucket>> | undefined;
const overlayPrefix = 'or3-workspace-cloud-e2e-';
await sweepStaleOverlays();
const root = await mkdtemp(join(tmpdir(), overlayPrefix));
await writeFile(join(root, '.owner-pid'), String(process.pid));
// --watch keeps accounts, data, sign-in secrets and the port across restarts.
// Delete output/workspace-cloud-dev to start over. Test runs stay disposable.
const watch = process.argv.includes('--watch');
const state = watch ? join(sourceRoot, 'output', 'workspace-cloud-dev') : root;
const secret = () => crypto.randomUUID() + crypto.randomUUID();
let kept: { port?: number; jwt: string; refresh: string; storage: string } = { jwt: secret(), refresh: secret(), storage: secret() };
if (watch) {
    await mkdir(state, { recursive: true });
    try { kept = { ...kept, ...JSON.parse(await readFile(join(state, 'dev-state.json'), 'utf8')) }; }
    catch (error) { if ((error as { code?: string }).code !== 'ENOENT') throw error; }
}
async function removeOverlay(directory = root) {
    // Installed extension copies have read-only directories. Never follow the
    // overlay's dependency/source symlinks when restoring deletion permissions.
    async function writableDirectories(path: string): Promise<void> {
        const stat = await lstat(path);
        if (stat.isSymbolicLink() || !stat.isDirectory()) return;
        await chmod(path, stat.mode | 0o700);
        for (const name of await readdir(path)) await writableDirectories(join(path, name));
    }
    try { await writableDirectories(directory); }
    catch (error) { if ((error as { code?: string }).code !== 'ENOENT') throw error; }
    await rm(directory, { recursive: true, force: true });
}
/** Reclaim copies left by runs that were killed before they could clean up. */
async function sweepStaleOverlays() {
    const temporary = tmpdir();
    for (const name of await readdir(temporary).catch(() => [])) {
        if (!name.startsWith(overlayPrefix)) continue;
        const directory = join(temporary, name);
        try {
            const stat = await lstat(directory);
            if (!stat.isDirectory() || Date.now() - stat.mtimeMs < 24 * 60 * 60 * 1000) continue;
            const owner = Number(await readFile(join(directory, '.owner-pid'), 'utf8').catch(() => ''));
            if (Number.isInteger(owner) && owner > 1) {
                try { process.kill(owner, 0); continue; }
                catch (error) { if ((error as { code?: string }).code !== 'ESRCH') continue; }
            }
            await removeOverlay(directory);
        } catch { /* Best effort: another run may own or be removing it. */ }
    }
}
try {
    for (const name of await readdir(sourceRoot)) {
        throwIfStopped();
        if (name.startsWith('.') || ['node_modules', 'output', 'test-results', 'playwright-report'].includes(name)) continue;
        if (['package.json', 'nuxt.config.ts', 'config.or3.ts', 'config.or3cloud.ts', 'playwright.config.ts', 'tsconfig.json'].includes(name)) {
            let contents = await readFile(join(sourceRoot, name), 'utf8');
            if (name === 'tsconfig.json' && journeys) {
                contents = contents.replaceAll('./.nuxt/', './.nuxt-e2e-journeys/');
            }
            if (name === 'nuxt.config.ts') {
                const allow = "allow: [resolve(__dirname, '..')]";
                if (!contents.includes(allow)) throw new Error('The disposable profile must preserve the source Vite allow tree.');
                contents = contents.replace(allow, `allow: [resolve(__dirname, '..'), ${JSON.stringify(resolve(sourceRoot, '..'))}, ${JSON.stringify(await realpath(join(sourceRoot, 'node_modules')))}]`);
                if (compiled) contents = contents.replace('export default defineNuxtConfig({', 'export default defineNuxtConfig({ sourcemap: false,')
                    .replace("minify: 'terser'", 'minify: false, reportCompressedSize: false')
                    .replace('compressPublicAssets: true', 'compressPublicAssets: false, sourceMap: false, minify: false');
            }
            await writeFile(join(root, name), contents);
        } else if (['scripts', 'app', 'server', 'shared', 'utils', 'plugins', 'extensions', 'official-plugins', 'modules', 'types'].includes(name)) {
            await cp(join(sourceRoot, name), join(root, name), { recursive: true });
        }
        else if (name !== 'or3.providers.generated.ts') await symlink(join(sourceRoot, name), join(root, name));
    }
    if (chatHome) {
        // Exercise both theme branches through the real theme manifest in this disposable copy.
        const disabled = join(root, 'app/theme/retro/theme.ts');
        const custom = join(root, 'app/theme/cyberpunk/theme.ts');
        const declaration = 'export default defineTheme({';
        for (const [path, fields] of [
            [disabled, 'chatEmptyState: false,'],
            [custom, `chatEmptyState: {}, componentContractVersion: 1,
                customComponents: { 'chat-empty-state': './components/E2eChatHome.vue' },`],
        ] as const) {
            const source = await readFile(path, 'utf8');
            if (!source.includes(declaration)) throw new Error(`Cannot seed the chat-home theme fixture in ${path}`);
            await writeFile(path, source.replace(declaration, `${declaration}\n    ${fields}`));
        }
        const components = join(root, 'app/theme/cyberpunk/components');
        await mkdir(components, { recursive: true });
        await writeFile(join(components, 'E2eChatHome.vue'),
            '<template><section class="chat-empty-state" aria-label="Custom theme start screen"><h1>Custom theme welcome</h1></section></template>');
    }
    // Wrap the copied setup step only in this disposable server to exercise a real interrupted request.
    const applyPath = join(root, 'server/workspace-templates/apply.ts');
    await cp(applyPath, join(root, 'server/workspace-templates/apply-original.ts'));
    await writeFile(applyPath, `import { getHeader, createError } from 'h3';
import { applyTemplate as apply } from './apply-original';
export function applyTemplate(...args: Parameters<typeof apply>) {
    if (getHeader(args[0], 'x-test-interrupt-template')) throw createError({ statusCode: 503, statusMessage: 'Interrupted template setup' });
    return apply(...args);
}`);
    await mkdir(join(root, 'node_modules'));
    for (const name of await readdir(join(sourceRoot, 'node_modules'))) {
        throwIfStopped();
        // Vite writes transformed modules here. Sharing this symlink between
        // disposable servers lets one optimizer invalidate another's chunks.
        if (name === '.cache' || name === '.vite') continue;
        const provider = providers.find(pkg => pkg.name === name);
        if (provider) await cp(provider.path, join(root, 'node_modules', name), {
            recursive: true,
            dereference: true,
            // Source checkout dependencies and Git metadata are not provider artifacts.
            // They may also contain dangling links or live sockets.
            filter: path => !development || !['node_modules', '.git'].some(name => path === join(provider.path, name)),
        });
        else await symlink(join(sourceRoot, 'node_modules', name), join(root, 'node_modules', name));
    }
    const serveProbe = (port: number) => Bun.serve({ hostname: '127.0.0.1', port, fetch: () => new Response('port probe') });
    let probe: ReturnType<typeof serveProbe>;
    try { probe = serveProbe(kept.port ?? 0); }
    catch { probe = serveProbe(0); }
    const port = probe.port!;
    if (watch) await writeFile(join(state, 'dev-state.json'), JSON.stringify({ ...kept, port }), { mode: 0o600 });
    await probe.stop(true);
    // Nitro's dev worker has no client socket. Exercise trial eligibility through
    // the existing loopback proxy, which replaces untrusted forwarding headers.
    let billingHttpsPort: number | undefined;
    if (billing && !process.argv.includes('--build')) {
        const httpsProbe = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => new Response('port probe') });
        billingHttpsPort = httpsProbe.port!;
        await httpsProbe.stop(true);
        const certificate = track(Bun.spawn(['openssl', 'req', '-x509', '-newkey', 'rsa:2048', '-nodes',
            '-keyout', join(root, 'dev.key'), '-out', join(root, 'dev.crt'), '-days', '1', '-subj', '/CN=localhost', '-addext', 'subjectAltName=IP:127.0.0.1,DNS:localhost'],
        { stdout: 'ignore', stderr: 'ignore' }));
        if (await finished(certificate)) throw new Error('Disposable HTTPS certificate generation failed.');
    }
    if (shop) {
        // Aliases resolve through the tsconfig override in the package script.
        const { startShopRegistry } = await import('../../tests/e2e/fixtures/shop-registry');
        registry = await startShopRegistry({
            root: join(root, 'registry'), pro, writingDesk,
            cert: await readFile(join(root, 'dev.crt'), 'utf8'),
            key: await readFile(join(root, 'dev.key'), 'utf8'),
        });
    }
    if (shopAdmin) {
        const { startCloudConnectorFixture } = await import('../../tests/e2e/fixtures/connectors-cloud');
        connectorService = startCloudConnectorFixture(crypto.randomUUID(), async () => null);
    }
    if (compiled && connectorService && !watch && !process.argv.includes('--build')) {
        // Keep the original compiled guard as an independent negative control. Only
        // the disposable copy can reach this run's one randomly allocated origin.
        const origin = connectorService.url.origin;
        const directory = join(root, 'server/connectors');
        const path = join(directory, 'destination.ts');
        const guard = "import.meta.dev && process.env.TEST === 'true'";
        const source = await readFile(path, 'utf8');
        if (!/^http:\/\/127\.0\.0\.1:\d+$/.test(origin) || source.split(guard).length !== 2 ||
            await realpath(path) !== join(await realpath(root), 'server/connectors/destination.ts'))
            throw new Error('Unexpected disposable connector fixture or guard.');
        await writeFile(join(directory, 'destination-production.ts'), source, { flag: 'wx' });
        const adapter = source.replace(guard, `process.env.TEST === 'true' &&
            process.env.OR3_WORKSPACE_CLOUD_E2E_DIR === ${JSON.stringify(root)} &&
            process.cwd() === ${JSON.stringify(await realpath(root))} &&
            url.origin === ${JSON.stringify(origin)}`);
        await writeFile(path, `import { connectorUrl as productionUrl } from './destination-production';
import { throws } from 'node:assert/strict';
throws(() => productionUrl(${JSON.stringify(origin)}), /Invalid connector destination/);
${adapter}`);
    }
    if (storageProvider === 's3') bucket = await prepareS3TestBucket(`http://127.0.0.1:${port}`);
    await writeFile(join(root, 'profile.json'), JSON.stringify({ root, origin: `http://127.0.0.1:${port}`, syncProvider: convex ? 'convex' : 'sqlite', storageProvider, providers }));
    let calendarCandidate: string | undefined;
    if (chatHome && !generatedWidgets && !convex && storageProvider === 'fs' && !process.argv.includes('--build')) {
        const calendarSource = join(sourceRoot, 'examples/plugins/workspace-calendar');
        const calendar = join(root, 'calendar-fixture');
        const sdk = join(sourceRoot, 'packages/plugin-sdk');
        const cli = join(sdk, 'bin/or3-plugin.mjs');
        await cp(calendarSource, calendar, {
            recursive: true,
            filter: path => !['dist', 'node_modules', '.or3-pack'].some(name => path === join(calendarSource, name)),
        });
        // The package checker follows symlinks. Install the SDK's source
        // exports inside the fixture so they resolve under node_modules.
        const installed = join(calendar, 'node_modules/@or3/plugin-sdk');
        await mkdir(installed, { recursive: true });
        await cp(join(sdk, 'package.json'), join(installed, 'package.json'));
        await cp(join(sdk, 'src'), join(installed, 'src'), { recursive: true });
        calendarCandidate = join(root, 'workspace-calendar-candidate');
        await writeFile(join(root, 'launcher.json'), JSON.stringify({ host: '127.0.0.1', port }));
        for (const args of [
            ['bun', 'run', '--cwd', sdk, 'build'],
            ['bun', cli, 'candidate', calendar, '--out', calendarCandidate],
        ]) {
            throwIfStopped();
            const stage = track(Bun.spawn(args, { cwd: sourceRoot, stdout: 'inherit', stderr: 'inherit' }));
            if (await finished(stage) !== 0) throw new Error('The workspace calendar package could not be assembled.');
        }
    }
    const testSelection = pro ? ['tests/e2e/shop-pro.spec.ts'] : shop ? [
        `tests/e2e/${shopAdmin ? 'shop-admin' : 'shop'}.spec.ts`, '--grep-invert',
        grep ? 'Shop without hosted billing' : '@shop-catalog|@shop-ui|@shop-display|Shop closed|Shop without hosted billing',
    ] : billing ? ['tests/e2e/hosted-billing.spec.ts']
        // Playwright treats this as a path filter: every tests/e2e/workspace-chat-home*.spec.ts file.
        : generatedWidgets ? ['tests/e2e/workspace-chat-home-generated.spec.ts']
        : chatHome ? ['tests/e2e/workspace-chat-home']
        : process.env.PW_EXPLORER_CLOUD_PROFILE === 'true' ? ['tests/e2e/shared-file-explorer-cloud.spec.ts']
        : ['tests/e2e/or3-cloud-auth.spec.ts', '--grep', 'workspace cloud profile'];
    const command = process.argv.includes('--build') ? ['bun', 'run', 'build']
        : watch ? ['bun', 'run', 'dev', '--host', '127.0.0.1', '--port', String(port)]
        : ['bunx', 'playwright', 'test', ...testSelection, ...(grep ? ['--grep', grep] : []), '--workers=1', ...(pro || shopAdmin ? ['--retries=0'] : []), '--reporter=line', trace, '--output', join(root, 'test-results')];
    if (watch) {
        console.log(`Disposable cloud Chrome profile: http://127.0.0.1:${port}/`);
        if (calendarCandidate) console.log(`Workspace calendar candidate: ${calendarCandidate}`);
    }
    const linkSecret = secret();
    const spawnInOverlay = (command: string[], hostedBilling = billing, extra: Record<string, string> = {}) => Bun.spawn(command, {
        cwd: root, stdout: 'inherit', stderr: 'inherit', env: {
            ...process.env,
            // A development server started here stops if this run is killed.
            OR3_DEV_OWNER_PID: String(process.pid),
            // The automated workspace scenarios send every simulated device through the same loopback IP.
            ...(!watch && !billing && !process.argv.includes('--build') && !process.env.OR3_RATE_LIMIT_OVERRIDES_JSON
                ? { OR3_RATE_LIMIT_OVERRIDES_JSON: JSON.stringify({ 'auth:session': { maxRequests: 120 } }) } : {}),
            SSR_AUTH_ENABLED: 'true', AUTH_PROVIDER: 'basic-auth', OR3_AUTH_PROVIDER: 'basic-auth',
            OR3_GUEST_ACCESS_ENABLED: 'false', OR3_AUTH_REGISTRATION_MODE: 'open', OR3_AUTH_AUTO_PROVISION: 'true',
            OR3_LOCAL_PROVIDERS: 'false', OR3_USE_LOCAL_PACKAGES: 'false',
            OR3_SYNC_ENABLED: 'true', OR3_CLOUD_SYNC_ENABLED: 'true', OR3_SYNC_PROVIDER: convex ? 'convex' : 'sqlite',
            VITE_CONVEX_URL: convex?.url ?? '', CONVEX_SELF_HOSTED_ADMIN_KEY: convex?.adminKey ?? '',
            OR3_CONVEX_ALLOW_INSECURE_HTTP: convex ? 'true' : 'false',
            OR3_SQLITE_DRIVER: 'better-sqlite3', OR3_SQLITE_DB_PATH: join(state, 'sync.sqlite'),
            OR3_PLUGIN_DEV_COOKIE_SCOPE: watch ? 'workspace-cloud-dev' : root.split('/').at(-1),
            OR3_BASIC_AUTH_DB_PATH: join(state, 'auth.sqlite'),
            OR3_BASIC_AUTH_JWT_SECRET: kept.jwt,
            OR3_BASIC_AUTH_REFRESH_SECRET: kept.refresh,
            OR3_BASIC_AUTH_BOOTSTRAP_EMAIL: 'workspace-e2e@example.test',
            OR3_BASIC_AUTH_BOOTSTRAP_PASSWORD: 'DisposableWorkspaceE2e!123',
            OR3_STORAGE_ENABLED: 'true', OR3_CLOUD_STORAGE_ENABLED: 'true', NUXT_PUBLIC_STORAGE_PROVIDER: storageProvider, OR3_STORAGE_PROVIDER: storageProvider,
            ...bucket?.env,
            OR3_STORAGE_FS_ROOT: join(state, 'storage'), OR3_STORAGE_FS_TOKEN_SECRET: kept.storage,
            OR3_PRODUCTION_JOURNEY_TEST_HARNESS: journeys ? 'true' : 'false',
            OR3_PUBLIC_DOMAIN: 'workspace.example.test',
            OR3_BACKGROUND_STREAMING_ENABLED: 'false', OR3_WORKSPACE_CLOUD_E2E: 'true', OR3_WORKSPACE_CLOUD_E2E_DIR: root,
            OR3_WORKSPACE_CHAT_HOME_E2E: chatHome ? 'true' : 'false',
            ...(generatedWidgets ? { OR3_ADMIN_JWT_SECRET: crypto.randomUUID() + crypto.randomUUID() } : {}),
            ...(calendarCandidate ? {
                OR3_WORKSPACE_CHAT_HOME_CALENDAR_CANDIDATE: calendarCandidate,
                OR3_PLUGIN_DEVELOPMENT: '1', OR3_PLUGIN_DEV_PROFILE: root,
                OR3_EXTENSIONS_ROOT: join(state, 'calendar-extensions'),
                OR3_PLUGIN_MODULE_LOADER_V2_ENABLED: 'true',
                OR3_PLUGIN_RUNTIME_V2_ENABLED: 'true',
                OR3_PLUGIN_ISOLATION_ENABLED: 'true',
                OR3_ADMIN_JWT_SECRET: crypto.randomUUID() + crypto.randomUUID(),
            } : {}),
            // This disposable profile does not persist personal model credentials.
            NUXT_SECRETS_PROVIDER: '',
            OR3_ADMIN_DATA_DIR: join(state, 'admin'), PW_PORT: String(port), PW_SKIP_WEB_SERVER: String(compiled),
            OR3_ADMIN_USERNAME: 'workspace-e2e-admin', OR3_ADMIN_PASSWORD: 'DisposableAdminE2e!123',
            OR3_HOSTED_BILLING_ENABLED: hostedBilling ? 'true' : 'false',
            ...(hostedBilling ? {
                ...(billingHttpsPort && !compiled ? {
                    OR3_TRUST_PROXY: 'true', OR3_FORWARDED_FOR_HEADER: 'x-forwarded-for',
                    OR3_DEV_HTTPS_CERT: join(root, 'dev.crt'), OR3_DEV_HTTPS_KEY: join(root, 'dev.key'),
                    OR3_DEV_HTTPS_PORT: String(billingHttpsPort),
                } : {}),
                OR3_BILLING_STRIPE_SECRET_KEY: stripeEnv?.OR3_BILLING_STRIPE_SECRET_KEY ?? 'sk_test_disposable_no_network',
                OR3_BILLING_STRIPE_WEBHOOK_SECRET: stripeEnv?.OR3_BILLING_STRIPE_WEBHOOK_SECRET ?? 'whsec_disposable_no_network',
                OR3_BILLING_STRIPE_MONTHLY_PRICE_ID: stripeEnv?.OR3_BILLING_STRIPE_MONTHLY_PRICE_ID ?? (!stripeEnv && process.argv.includes('--paired') ? 'price_disposable_month' : ''),
                OR3_BILLING_STRIPE_MANAGED_PAYMENTS_ENABLED: stripeEnv?.OR3_BILLING_STRIPE_MANAGED_PAYMENTS_ENABLED ?? 'false',
                OR3_BILLING_STRIPE_PRICE_ID: stripeEnv?.OR3_BILLING_STRIPE_PRICE_ID ?? 'price_disposable_no_network',
                OR3_BILLING_BASE_URL: `http://127.0.0.1:${port}`,
                OR3_BILLING_SQLITE_PATH: join(root, 'billing.sqlite'),
            } : {}),
            ...(pro ? {
                OR3_PRO_E2E: 'true', OR3_WRITING_DESK: String(writingDesk), OR3_PRO_REBUILD: 'false', OR3_EXTENSIONS_ROOT: join(root, 'extensions'),
                OR3_LIBRARY_LINK_SECRET: linkSecret, NUXT_ADMIN_LIBRARY_LINK_SECRET: linkSecret,
            } : {}),
            ...(registry ? {
                OR3_SHOP_ENABLED: 'true',
                OR3_PLUGIN_MODULE_LOADER_V2_ENABLED: 'true', OR3_PLUGIN_RUNTIME_V2_ENABLED: 'true', OR3_PLUGIN_ISOLATION_ENABLED: 'true',
                OR3_MARKETPLACE_REGISTRY_ORIGIN: registry.origin, OR3_MARKETPLACE_RELEASE_KEYS: registry.releaseKeys,
                OR3_MARKETPLACE_INSTALL_ENABLED: 'true', NODE_EXTRA_CA_CERTS: join(root, 'dev.crt'),
            } : {}),
            // Lets the server reach this one loopback service, which its address checks otherwise refuse.
            ...(connectorService ? { TEST: 'true', OR3_CONNECTORS_E2E_ORIGIN: connectorService.url.origin } : {}),
            OPENROUTER_API_KEY: chatHome ? 'disposable-chat-home-model-key' : '',
            OR3_OPENROUTER_API_KEY: chatHome ? 'disposable-chat-home-model-key' : '',
            NUXT_OPENROUTER_API_KEY: chatHome ? 'disposable-chat-home-model-key' : '',
            ...(chatHome ? { OR3_OPENROUTER_BASE_URL: `http://127.0.0.1:${port}/api/__or3-e2e` } : {}),
            ...extra,
        },
    });
    const run = (...args: Parameters<typeof spawnInOverlay>) => {
        throwIfStopped();
        return track(spawnInOverlay(...args));
    };
    const server = compiled && await finished(run(['bun', 'run', 'build'], billing, { NODE_OPTIONS: '--max-old-space-size=2200' })) === 0
        ? run(['node', '--max-old-space-size=768', ...(writingDesk ? ['--import', './scripts/test/writing-desk-loopback.mjs'] : []), '.output/server/index.mjs'], billing, { NODE_ENV: 'production', HOST: '127.0.0.1', PORT: String(port), OR3_ADMIN_JWT_SECRET: crypto.randomUUID() + crypto.randomUUID() }) : null;
    if (compiled && !server) throw new Error('The compiled test site could not be built.');
    for (let attempt = 0; server && attempt < 60; attempt++) {
        throwIfStopped();
        if (await fetch(`http://127.0.0.1:${port}/api/health`).catch(() => null)) break;
        await Bun.sleep(1_000);
    }
    process.exitCode = await finished(run(command));
    server?.kill();
    await server?.exited;
    if (pro && !writingDesk && registry && process.exitCode === 0) {
        const { restoreProSnapshot } = await import('./shop-pro-rebuild');
        const restored = await restoreProSnapshot(root, registry.origin, registry.releaseKeys);
        const next = serveProbe(0);
        const replacementPort = next.port!;
        await next.stop(true);
        if (replacementPort === port) throw new Error('Rebuild requires a distinct loopback port.');
        const url = 'http://127.0.0.1:' + replacementPort;
        const environment = {
            OR3_PRO_REBUILD: 'true', PW_PORT: String(replacementPort),
            OR3_ADMIN_DATA_DIR: join(restored, 'admin'), OR3_EXTENSIONS_ROOT: join(restored, 'extensions'),
            OR3_STORAGE_FS_ROOT: join(restored, 'storage'), OR3_SQLITE_DB_PATH: join(restored, 'sync.sqlite'),
            OR3_BASIC_AUTH_DB_PATH: join(restored, 'auth.sqlite'), OR3_BILLING_SQLITE_PATH: join(restored, 'billing.sqlite'),
            OR3_BILLING_BASE_URL: url,
        };
        const replacement = run(['node', '--max-old-space-size=768', '.output/server/index.mjs'], true, {
            ...environment, NODE_ENV: 'production', HOST: '127.0.0.1', PORT: String(replacementPort),
            OR3_ADMIN_JWT_SECRET: secret(),
        });
        try {
            for (let attempt = 0; attempt < 60; attempt++) {
                throwIfStopped();
                if ((await fetch(url + '/api/health', { redirect: 'error' }).catch(() => null))?.ok) break;
                if (attempt === 59) throw new Error('Restored Pro server failed its health check.');
                await Bun.sleep(1_000);
            }
            process.exitCode = await finished(run(command.map(arg => arg === join(root, 'test-results')
                ? join(root, 'test-results-rebuild') : arg), true, environment));
        } finally {
            replacement.kill();
            await replacement.exited;
        }
    }
    if (shop && process.exitCode === 0 && process.argv.includes('--managed')) {
        throwIfStopped();
        const drill = track(Bun.spawn(['bun', 'scripts/test/run-shop-managed-record-drill.ts', root], {
            cwd: sourceRoot, stdout: 'inherit', stderr: 'inherit',
        }));
        process.exitCode = await finished(drill);
    }
    // Reuse the disposable deployment and reset Nuxt and Chromium between journeys.
    // This also proves the storefront switch and rights survive a server restart.
    if (shop && !grep && !watch && !compiled && !process.argv.includes('--build')) {
        for (const [pattern, folder, hosted] of [
            ['@shop-catalog', 'test-results-catalog', true],
            ['@shop-ui', 'test-results-ui', true],
            ['@shop-display', 'test-results-display', true],
            ['Shop closed', 'test-results-closed', true],
            ['Shop without hosted billing', 'test-results-free-only', false],
        ] as const) {
            if (process.exitCode !== 0) break;
            process.exitCode = await finished(run(['bunx', 'playwright', 'test', 'tests/e2e/shop.spec.ts',
                '--grep', pattern, '--workers=1', '--reporter=line', trace, '--output', join(root, folder)], hosted));
        }
    }
    const profile = `cloud-${convex ? 'convex' : 'sqlite'}-${storageProvider}-${development ? 'development' : 'installed'}`;
    const output = join(sourceRoot, writingDesk ? 'output/writing-desk' : pro ? 'output/shop-pro' : shop ? (shopAdmin ? 'output/shop-admin' : 'output/shop')
        : billing ? (grep === '@fresh-accounts' ? 'output/hosted-billing/fresh-accounts' : 'output/hosted-billing')
        : chatHome ? `output/workspace-chat-home/${profile}`
        : `output/workspace-assistant-files/review-fixes/${profile}`);
    await mkdir(output, { recursive: true });
    for (const results of ['test-results', 'test-results-rebuild', 'test-results-catalog', 'test-results-ui', 'test-results-display', 'test-results-closed', 'test-results-free-only']) {
        try { await cp(join(root, results), join(output, results), { recursive: true }); }
        catch (error) { if ((error as { code?: string }).code !== 'ENOENT') throw error; }
    }
    const s3Prefix = bucket?.prefix;
    const bucketToRemove = bucket;
    bucket = undefined;
    await bucketToRemove?.cleanup();
    await removeOverlay();
    await writeFile(join(output, 'profile.json'), JSON.stringify({
        profile: `Basic Auth + ${convex ? 'Convex' : 'native SQLite'} + ${storageProvider} storage`,
        sourceRoot, providers, port,
        temporaryDataRemoved: true, s3Prefix, s3CleanupComplete: s3Prefix ? true : undefined, exitCode: process.exitCode,
    }, null, 2) + '\n');
} catch (error) {
    if (!stoppedBy) throw error;
} finally {
    // Servers must stop writing into the copy before it is removed.
    await stopChildren();
    await registry?.stop();
    await connectorService?.stop(true);
    try { await bucket?.cleanup(); } finally { await removeOverlay(); }
    if (stoppedBy) process.exit(stoppedExitCode());
}
