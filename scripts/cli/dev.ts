#!/usr/bin/env node
/**
 * @module scripts/cli/dev
 *
 * Thin wrapper around `nuxt dev` that prevents the most common self-inflicted
 * wound: starting a second dev server while an old one is still running
 * (which makes code changes appear to "not apply" and API routes 404).
 *
 * Behavior:
 * - Determines the target port from `--port`, `PORT`, or the default 3000.
 * - If the port is free, forwards all arguments to `nuxt dev`.
 * - If the port is busy, explains what is likely wrong and offers to start
 *   on the next free port (interactive) or exits with instructions (CI).
 */
import { spawnSync } from 'cross-spawn';
import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import readline from 'node:readline/promises';
import { stdin as input, stdout as output } from 'node:process';
import { basename, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
    detectPackageManager,
    runForegroundCommand,
    type PackageManager,
    type PackageManagerCommand,
} from '../../shared/cloud/wizard/package-manager';
import { isPortAvailable } from '../../shared/cloud/wizard/dev-server';
import { prepareLocalProviders } from '../../shared/dev/local-providers';
import { prepareConvexBackend } from '../../shared/dev/convex-backend';
import { prepareSourceSecrets } from '../../shared/dev/secrets';
import { nuxtRuntime, usesBunSqlite, usesSqliteProvider } from '../../shared/dev/nuxt-runtime';
import { createDevelopmentEnvironment, developmentEnvFile } from '../../shared/dev/environment';
import { superviseDevelopment, createDevelopmentPrerequisiteCheck, watchOwnerProcess } from '../../shared/dev/restart-supervisor';

const inheritedEnvironment = { ...process.env };
let reloadEnvironment: () => Promise<NodeJS.ProcessEnv>;

export const DEFAULT_PORT = 3000;

export type NativeSqliteDependencyTarget = {
    cwd: string;
    label: string;
};

type NativeSqliteDependencyHooks = {
    verify?: (target: NativeSqliteDependencyTarget) => void;
    repair?: (
        target: NativeSqliteDependencyTarget,
        packageManager: PackageManager,
    ) => Promise<void>;
};

function enabled(value: string | undefined): boolean {
    return value?.trim().toLowerCase() === 'true';
}

function probeRuntime(runtime: string, source: string, label: string): void {
    // Explicit exit also covers Bun versions that lose uncaught CJS errors in -e.
    const result = spawnSync(runtime, ['-e', `
        try { ${source} } catch (error) {
            console.error(error instanceof Error ? error.message : String(error));
            process.exit(1);
        }
    `], {
        encoding: 'utf8', timeout: 10_000, maxBuffer: 64 * 1024,
    });
    if (result.error || result.status !== 0) {
        const detail = result.error?.message ||
            (result.signal ? `runtime exited with ${result.signal}` : result.stderr.trim());
        throw new Error(`${label}: ${detail}`);
    }
}

/** Whether the active configuration needs the native better-sqlite3 binding. */
export function usesNativeSqlite(
    env: NodeJS.ProcessEnv = process.env,
): boolean {
    if (!enabled(env.SSR_AUTH_ENABLED)) return false;

    const authProvider =
        env.OR3_AUTH_PROVIDER?.trim().toLowerCase() ||
        env.AUTH_PROVIDER?.trim().toLowerCase();
    if (authProvider === 'basic-auth') return true;

    const sqliteDriver =
        env.OR3_SQLITE_DRIVER?.trim().toLowerCase() || 'better-sqlite3';
    return (
        usesSqliteProvider(env) &&
        ['better-sqlite3', 'better', 'sqlite'].includes(sqliteDriver)
    );
}

/**
 * Find all copies that can be resolved by a source checkout. Published installs
 * only have the first target; contributor checkouts can also link provider repos.
 */
export function nativeSqliteDependencyTargets(
    env: NodeJS.ProcessEnv = process.env,
    projectRoot = process.cwd(),
): NativeSqliteDependencyTarget[] {
    if (!usesNativeSqlite(env)) return [];

    const targets: NativeSqliteDependencyTarget[] = [
        { cwd: projectRoot, label: 'OR3 Chat' },
    ];
    const authProvider =
        env.OR3_AUTH_PROVIDER?.trim().toLowerCase() ||
        env.AUTH_PROVIDER?.trim().toLowerCase();
    const sqliteDriver =
        env.OR3_SQLITE_DRIVER?.trim().toLowerCase() || 'better-sqlite3';

    if (authProvider === 'basic-auth') {
        targets.push({
            cwd: resolve(projectRoot, '..', 'or3-provider-basic-auth'),
            label: 'or3-provider-basic-auth',
        });
    }
    if (
        usesSqliteProvider(env) &&
        ['better-sqlite3', 'better', 'sqlite'].includes(sqliteDriver)
    ) {
        targets.push({
            cwd: resolve(projectRoot, env.OR3_PROJECT_SQLITE_SOURCE || '../or3-provider-sqlite'),
            label: 'or3-provider-sqlite',
        });
    }

    return targets;
}

/** True only for the ABI drift error produced by a stale native addon. */
export function isNativeAddonAbiMismatch(error: unknown): boolean {
    if (!(error instanceof Error)) return false;
    const moduleVersions = error.message.match(/NODE_MODULE_VERSION\s+\d+/g);
    return (
        moduleVersions !== null &&
        moduleVersions.length >= 2 &&
        /compiled against/.test(error.message) &&
        /\brequires\b/.test(error.message)
    );
}

function verifyNativeSqliteDependency(target: NativeSqliteDependencyTarget): void {
    const dependency = resolve(
        target.cwd,
        'node_modules',
        'better-sqlite3',
        'package.json',
    );
    if (!existsSync(dependency)) return;

    const requireFromTarget = createRequire(resolve(target.cwd, 'package.json'));
    const entry = requireFromTarget.resolve('better-sqlite3');
    probeRuntime(nuxtRuntime(), `
        const Database = require(${JSON.stringify(entry)});
        const database = new Database(':memory:');
        database.close();
    `, `Native SQLite preflight for ${target.label} failed under ${usesBunSqlite(process.env) ? 'Bun' : 'Node'}. Check better-sqlite3 compatibility with that runtime`);
}

function nativeSqliteRepairCommand(
    packageManager: PackageManager,
): PackageManagerCommand {
    if (packageManager === 'bun') {
        return {
            command: 'bun',
            args: ['install', '--force', '--frozen-lockfile'],
        };
    }
    return { command: 'npm', args: ['rebuild', 'better-sqlite3'] };
}

async function repairNativeSqliteDependency(
    target: NativeSqliteDependencyTarget,
    packageManager: PackageManager,
): Promise<void> {
    await runForegroundCommand(nativeSqliteRepairCommand(packageManager), {
        cwd: target.cwd,
        label: `Native SQLite repair for ${target.label}`,
    });
}

/**
 * Rebuild stale better-sqlite3 bindings before Nuxt can fail on their ABI.
 * Nothing runs when the active configuration does not use native SQLite.
 */
export async function ensureNativeSqliteDependencies(
    targets = nativeSqliteDependencyTargets(),
    packageManager = detectPackageManager(),
    hooks: NativeSqliteDependencyHooks = {},
): Promise<void> {
    const verify = hooks.verify ?? verifyNativeSqliteDependency;
    const repair = hooks.repair ?? repairNativeSqliteDependency;
    const staleTargets: NativeSqliteDependencyTarget[] = [];

    for (const target of targets) {
        try {
            verify(target);
        } catch (error) {
            if (!isNativeAddonAbiMismatch(error)) throw error;
            staleTargets.push(target);
        }
    }

    if (staleTargets.length === 0) return;

    console.log('');
    console.log('  Repairing native SQLite bindings for this runtime…');
    for (const target of staleTargets) {
        await repair(target, packageManager);
        try {
            verify(target);
        } catch (error) {
            throw new Error(
                `Native SQLite repair completed but ${target.label} still cannot load: ${
                    error instanceof Error ? error.message : String(error)
                }`,
            );
        }
        console.log(`  ✓ Repaired better-sqlite3 in ${target.label}`);
    }
    console.log('');
}

export function parsePort(argv: string[], env: NodeJS.ProcessEnv = process.env): number {
    for (let index = 0; index < argv.length; index += 1) {
        const arg = argv[index];
        if (arg === '--port') {
            const value = Number(argv[index + 1]);
            if (Number.isInteger(value) && value > 0) return value;
        }
        if (arg?.startsWith('--port=')) {
            const value = Number(arg.slice('--port='.length));
            if (Number.isInteger(value) && value > 0) return value;
        }
    }
    const envPort = Number(env.PORT);
    if (Number.isInteger(envPort) && envPort > 0) return envPort;
    return DEFAULT_PORT;
}

export function parseHost(argv: string[], env: NodeJS.ProcessEnv = process.env): string {
    for (let index = 0; index < argv.length; index += 1) {
        const arg = argv[index];
        if (arg === '--host') {
            const value = argv[index + 1];
            if (value && !value.startsWith('-')) return value;
            return '0.0.0.0';
        }
        if (arg?.startsWith('--host=')) {
            return arg.slice('--host='.length);
        }
    }
    return env.NUXT_HOST || env.NITRO_HOST || env.HOST || '127.0.0.1';
}

export { isPortAvailable };

export async function findFreePort(start: number, host: string): Promise<number | null> {
    for (let port = start + 1; port < start + 50; port += 1) {
        if (await isPortAvailable(port, host)) return port;
    }
    return null;
}

export function rewritePortArg(argv: string[], port: number): string[] {
    const next = [...argv];
    for (let index = 0; index < next.length; index += 1) {
        if (next[index] === '--port') {
            next[index + 1] = String(port);
            return next;
        }
        if (next[index]?.startsWith('--port=')) {
            next[index] = `--port=${port}`;
            return next;
        }
    }
    next.push('--port', String(port));
    return next;
}

/**
 * Node 22+ exposes an experimental server-side localStorage global. Nuxt's
 * devtools dependency sees Node's built-in navigator and probes that global,
 * which otherwise emits an ExperimentalWarning after the first browser load.
 * Keep its ephemeral state inside Nuxt's ignored build directory.
 */
export function nuxtDevEnvironment(
    env: NodeJS.ProcessEnv = process.env,
    projectRoot = process.cwd(),
): NodeJS.ProcessEnv {
    const nodeMajor = Number(process.versions.node.split('.')[0]);
    const nodeOptions = env.NODE_OPTIONS?.trim() ?? '';
    if (
        usesBunSqlite(env) ||
        nodeMajor < 22 ||
        /(?:^|\s)--localstorage-file(?:=|\s|$)/.test(nodeOptions)
    ) {
        return env;
    }

    const localStorageFile = env.OR3_PLUGIN_WATCH_ROOT && env.OR3_PLUGIN_DEV_PROFILE
        ? resolve(projectRoot, '.nuxt-plugin-dev', basename(env.OR3_PLUGIN_DEV_PROFILE), 'node-localstorage')
        : resolve(projectRoot, '.nuxt', 'node-localstorage');
    return {
        ...env,
        NODE_OPTIONS: [nodeOptions, `--localstorage-file=${localStorageFile}`]
            .filter(Boolean)
            .join(' '),
    };
}

async function runNuxtDev(argv: string[]): Promise<number> {
    const controller = new AbortController();
    const interrupt = () => controller.abort();
    // Keep handling repeated signals until both Nuxt and the vault have closed.
    process.on('SIGINT', interrupt);
    process.on('SIGTERM', interrupt);
    // A closed terminal or agent shell must not leave Nuxt or the vault running.
    process.on('SIGHUP', interrupt);
    // Read the launcher's environment only: a PID saved in .env would be stale.
    const unwatchOwner = watchOwnerProcess(inheritedEnvironment.OR3_DEV_OWNER_PID, interrupt);
    let secrets: Awaited<ReturnType<typeof prepareSourceSecrets>> | undefined;
    try {
        const localProviders = await prepareLocalProviders(process.cwd());
        controller.signal.throwIfAborted();
        secrets = await prepareSourceSecrets(process.cwd(), nuxtDevEnvironment(), {
            envFile: developmentEnvFile(process.cwd(), argv, inheritedEnvironment),
            custodyRoot: process.env.OR3_PLUGIN_WATCH_ROOT ? process.env.OR3_PLUGIN_DEV_PROFILE : undefined,
            signal: controller.signal,
        });
        controller.signal.throwIfAborted();
        const startupEnv = await prepareConvexBackend(process.cwd(), secrets.env, localProviders, { loadEnv: false });
        controller.signal.throwIfAborted();
        const secretsEnvironment = secrets.env;
        const requireFromProject = createRequire(resolve(process.cwd(), 'package.json'));
        const entry = resolve(dirname(requireFromProject.resolve('nuxt/package.json')), 'bin/nuxt.mjs');
        const host = parseHost(argv);
        // An explicit host also bypasses malformed Nuxt dev-server cache hints.
        const listenArgs = argv.some(arg => arg === '--host' || arg.startsWith('--host='))
            ? argv
            : [`--host=${host}`, ...argv];
        if (process.platform === 'win32') {
            await runForegroundCommand({ command: nuxtRuntime(startupEnv), args: [entry, 'dev', ...listenArgs] }, {
                cwd: process.cwd(), env: { ...startupEnv, OR3_DEV_PROVIDER_MODULES: JSON.stringify(localProviders) },
                label: 'Nuxt development',
            });
            return 0;
        }
        const preparedArtifacts = [entry, ...Object.values(localProviders)];
        const manifest = requireFromProject('./package.json') as { dependencies?: Record<string, string> };
        for (const name of Object.keys(manifest.dependencies ?? {}).filter(name => name.startsWith('or3-provider-'))) {
            try { preparedArtifacts.push(requireFromProject.resolve(`${name}/nuxt`)); } catch { /* Unselected optional provider. */ }
        }
        return await superviseDevelopment({
            signal: controller.signal,
            root: process.cwd(), runtime: nuxtRuntime(startupEnv), args: [resolve(process.cwd(), 'shared/dev/nuxt-child.mjs'), ...listenArgs],
            origin: `http://${host === '0.0.0.0' ? '127.0.0.1' : host === '::' ? '[::1]' : host.includes(':') ? `[${host}]` : host}:${parsePort(argv)}`,
            envFile: developmentEnvFile(process.cwd(), argv, inheritedEnvironment),
            environment: async () => ({
                ...nuxtDevEnvironment(await reloadEnvironment()),
                ...Object.fromEntries(Object.entries(secretsEnvironment).filter(([key]) => key.startsWith('NUXT_SECRETS_'))),
                OR3_DEV_PROVIDER_MODULES: JSON.stringify(localProviders),
            }),
            prerequisites: createDevelopmentPrerequisiteCheck(process.cwd(), preparedArtifacts),
        });
    } catch (error) {
        if (!controller.signal.aborted || error !== controller.signal.reason) throw error;
        return 0;
    } finally {
        unwatchOwner();
        try { await secrets?.close(); }
        finally {
            // The CLI may still be exiting when another queued signal arrives.
            // Keep its handlers until process exit; imported callers release theirs.
            if (!isDirectRun) {
                process.off('SIGINT', interrupt);
                process.off('SIGTERM', interrupt);
                process.off('SIGHUP', interrupt);
            }
        }
    }
}

export async function main(argv: string[] = process.argv.slice(2)): Promise<number> {
    const offline = argv.includes('--or3-offline');
    const ssr = argv.includes('--or3-ssr');
    const nuxtArgs = argv.filter(
        (arg) => arg !== '--or3-offline' && arg !== '--or3-ssr'
    ).map((arg, index, args) => {
        // Nuxt's string-option parser otherwise consumes the next flag as the
        // host and mistakes the supervisor's launch.env for the project root.
        return arg === '--host' && (!args[index + 1] || args[index + 1]!.startsWith('-'))
            ? '--host=0.0.0.0'
            : arg;
    });
    const sourceOverrides = { ...inheritedEnvironment };
    if (offline) Object.assign(sourceOverrides, { SSR_AUTH_ENABLED: 'false', NUXT_SECRETS_PROVIDER: '', OR3_SYNC_ENABLED: 'false', OR3_CLOUD_SYNC_ENABLED: 'false', OR3_STORAGE_ENABLED: 'false', OR3_CLOUD_STORAGE_ENABLED: 'false', OR3_BACKGROUND_STREAMING_ENABLED: 'false' });
    else if (ssr) sourceOverrides.SSR_AUTH_ENABLED = 'true';
    reloadEnvironment = createDevelopmentEnvironment(process.cwd(), nuxtArgs, sourceOverrides);
    Object.assign(process.env, await reloadEnvironment());
    if (offline) {
        Object.assign(process.env, {
            SSR_AUTH_ENABLED: 'false',
            NUXT_SECRETS_PROVIDER: '',
            OR3_SYNC_ENABLED: 'false',
            OR3_CLOUD_SYNC_ENABLED: 'false',
            OR3_STORAGE_ENABLED: 'false',
            OR3_CLOUD_STORAGE_ENABLED: 'false',
            OR3_BACKGROUND_STREAMING_ENABLED: 'false',
        });
    } else if (ssr) {
        process.env.SSR_AUTH_ENABLED = 'true';
    }

    if (usesBunSqlite(process.env)) {
        probeRuntime(nuxtRuntime(), `
            const { Database } = require('bun:sqlite');
            const database = new Database(':memory:');
            database.close();
        `, 'OR3_SQLITE_DRIVER=bun requires a working Bun runtime. Install the project-pinned Bun version');
    }
    await ensureNativeSqliteDependencies();

    const port = parsePort(nuxtArgs);
    const host = parseHost(nuxtArgs);

    if (await isPortAvailable(port, host)) {
        return await runNuxtDev(nuxtArgs);
    }

    console.log('');
    console.log(`  ⚠️  Port ${port} is already in use.`);
    console.log('');
    console.log('  Most likely another OR3/Nuxt dev server is still running.');
    console.log('  A stale server makes code changes appear to "not work"');
    console.log('  and can cause confusing 404s on API routes.');
    console.log('');
    console.log('  To kill whatever is using the port:');
    console.log(`    lsof -ti:${port} | xargs kill`);
    console.log('');

    const isInteractive = Boolean(input.isTTY && output.isTTY);
    const nextFree = await findFreePort(port, host);

    if (!isInteractive || nextFree === null) {
        if (nextFree !== null) {
            console.log(`  Or start on a free port instead:`);
            console.log(
                `    ${detectPackageManager()} run dev -- --port ${nextFree}`
            );
            console.log('');
        }
        return 1;
    }

    const rl = readline.createInterface({ input, output });
    try {
        const answer = (
            await rl.question(`  Start on port ${nextFree} instead? [Y/n]: `)
        )
            .trim()
            .toLowerCase();
        if (answer && answer !== 'y' && answer !== 'yes') {
            console.log('  Aborted. Free up the port and try again.');
            return 1;
        }
    } finally {
        rl.close();
    }

    console.log(`\n  Starting on http://localhost:${nextFree}\n`);
    return await runNuxtDev(rewritePortArg(nuxtArgs, nextFree));
}

const isDirectRun =
    process.argv[1] !== undefined &&
    resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));

if (isDirectRun) {
    main().then(
        (code) => process.exit(code),
        (error) => {
            console.error(error instanceof Error ? error.message : String(error));
            process.exit(1);
        }
    );
}
