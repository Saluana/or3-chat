#!/usr/bin/env node
import { spawn as crossSpawn } from 'cross-spawn';
import { configDotenv as loadDotenv } from 'dotenv';
import { readFileSync, existsSync } from 'node:fs';
import { totalmem } from 'node:os';
import { dirname, resolve } from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import {
    detectPackageManager,
    execPackageCommand,
    runForegroundCommand,
} from '../../shared/cloud/wizard/package-manager';
import { nuxtRuntime, usesSqliteProvider } from '../../shared/dev/nuxt-runtime';
import { buildInboxSqlite } from '../../shared/dev/inbox-sqlite';
import { prepareSourceSecrets } from '../../shared/dev/secrets';
import { prepareConvexBackend } from '../../shared/dev/convex-backend';

type Task = 'build' | 'generate-static' | 'type-check' | 'preview';

function run(
    command: string,
    args: string[],
    env: NodeJS.ProcessEnv
): Promise<void> {
    return new Promise((resolvePromise, rejectPromise) => {
        const child = crossSpawn(command, args, {
            stdio: 'inherit',
            env,
        });
        const interrupt = () => { child.kill('SIGINT'); };
        const terminate = () => { child.kill('SIGTERM'); };
        const cleanup = () => { process.off('SIGINT', interrupt); process.off('SIGTERM', terminate); };
        process.once('SIGINT', interrupt);
        process.once('SIGTERM', terminate);
        child.once('error', error => { cleanup(); rejectPromise(error); });
        child.once('exit', (code, signal) => {
            cleanup();
            if (code === 0) {
                resolvePromise();
            } else {
                rejectPromise(
                    new Error(
                        `${command} ${args.join(' ')} ${signal ? `was terminated by ${signal}` : `exited with code ${code ?? 'unknown'}`}.`
                    )
                );
            }
        });
    });
}

/**
 * PID of a live `nuxt dev` holding this checkout's `.nuxt`, from the lock Nuxt writes there.
 * That server keeps the generated types current; regenerating them in prepare mode would
 * replace its development configuration and force a server rebuild that can exhaust its heap.
 */
function activeDevServerPid(root: string): number | undefined {
    let lock: { pid?: unknown; command?: unknown } | null;
    try { lock = JSON.parse(readFileSync(resolve(root, '.nuxt/nuxt.lock'), 'utf8')); } catch { return undefined; }
    if (lock?.command !== 'dev' || typeof lock.pid !== 'number') return undefined;
    try { process.kill(lock.pid, 0); } catch (error) {
        // EPERM: the process exists but belongs to another user.
        if ((error as NodeJS.ErrnoException).code !== 'EPERM') return undefined;
    }
    return lock.pid;
}

/**
 * Default V8 heap of the type checker in MiB: half of physical memory, at least 4 GiB and
 * at most the 6 GiB that CI sets. Node's own default can run out of memory on this app.
 */
export function defaultTypeCheckHeapLimitMb(totalMemBytes: number): number {
    return Math.min(6144, Math.max(4096, Math.floor(totalMemBytes / (2 * 1024 * 1024))));
}

/**
 * Checks the app and shared projects with vue-tsc. `bun run type-check` checks the server and
 * node projects with native tsc afterwards, so a build of the whole solution would check them
 * twice. Shared code needs vue-tsc too: it imports app modules, which import `.vue` files.
 */
async function typeCheck(
    runtime: string,
    nuxtEntry: string,
    vueTsc: string,
    env: NodeJS.ProcessEnv,
): Promise<void> {
    const devPid = activeDevServerPid(process.cwd());
    if (devPid !== undefined && existsSync(resolve(process.cwd(), '.nuxt/tsconfig.app.json'))) {
        console.info(`[or3] A dev server (PID ${devPid}) keeps .nuxt types current; type-checking them without regenerating.`);
    } else {
        await run(runtime, [nuxtEntry, 'prepare'], env);
    }
    // Build info goes to each generated config's tsBuildInfoFile under .nuxt/cache, which
    // `nuxt prepare` keeps. vue-tsc discards it when its version or Vue options change.
    for (const project of ['.nuxt/tsconfig.app.json', '.nuxt/tsconfig.shared.json']) {
        await run(runtime, [vueTsc, '--noEmit', '-p', project, '--incremental'], env);
    }
}

export async function runNuxtTask(
    task: Task,
    env: NodeJS.ProcessEnv = process.env,
    args: string[] = [],
): Promise<void> {
    const packageManager = detectPackageManager();
    const fileEnv: Record<string, string> = {};
    // CLI defaults must be available before runtime and heap selection. Keep
    // explicit environment maps isolated and never mutate the caller's env.
    if (env === process.env) {
        loadDotenv({ processEnv: fileEnv, quiet: true });
    }
    const taskEnv = { ...fileEnv, ...env };
    // Never carry a local artifact into an ordinary build from the environment.
    delete taskEnv.OR3_INBOX_SQLITE_BUILD;
    if (task === 'build' && args.includes('--inbox-sqlite')) {
        const source = taskEnv.OR3_PROJECT_SQLITE_SOURCE;
        const driver = taskEnv.OR3_SQLITE_DRIVER?.trim().toLowerCase() || 'better-sqlite3';
        if (!source || !usesSqliteProvider(taskEnv) || taskEnv.OR3_LOCAL_PROVIDERS === 'false' ||
            !['better-sqlite3', 'better', 'sqlite'].includes(driver)) {
            throw new Error('--inbox-sqlite requires an SSR better-sqlite3 profile, OR3_PROJECT_SQLITE_SOURCE and local providers enabled.');
        }
        taskEnv.OR3_INBOX_SQLITE_BUILD = await buildInboxSqlite(resolve(source), (cwd, label) =>
            runForegroundCommand({ command: 'bun', args: ['run', 'build'] }, { cwd, label }),
        );
    }
    // Apply Nuxt preview's runtime default before the custody preflight.
    if (task === 'preview') taskEnv.NODE_ENV ||= 'production';
    // Prerender has no account credentials. Keep custody out of the build
    // process; application-plan still emits the concrete runtime selection.
    if (task === 'build') taskEnv.NUXT_SECRETS_PROVIDER = '';
    // Node accepts underscore aliases and double-quoted NODE_OPTIONS tokens.
    // A percentage cap is also an operator-selected limit; never override it.
    const explicitHeapLimit = /(?:^|[\s"])--max[-_]old[-_]space[-_]size(?:[-_]percentage)?(?:=|\s|"|$)/
        .test(taskEnv.NODE_OPTIONS ?? '');
    const defaultHeapLimitMb =
        task === 'build'
            ? 4096
            : task === 'type-check'
              ? defaultTypeCheckHeapLimitMb(totalmem())
              : undefined;
    if (defaultHeapLimitMb !== undefined && !explicitHeapLimit) {
        taskEnv.NODE_OPTIONS = [
            taskEnv.NODE_OPTIONS,
            `--max-old-space-size=${defaultHeapLimitMb}`,
        ]
            .filter(Boolean)
            .join(' ');
    }
    if (task === 'generate-static') {
        taskEnv.SSR_AUTH_ENABLED = 'false';
    } else if (task === 'type-check') {
        taskEnv.SSR_AUTH_ENABLED = 'true';
    }

    const requireFromProject = createRequire(resolve(process.cwd(), 'package.json'));
    const nuxtEntry = resolve(dirname(requireFromProject.resolve('nuxt/package.json')), 'bin/nuxt.mjs');
    const runtime = task === 'type-check'
        ? (process.versions.bun ? 'node' : process.execPath)
        : nuxtRuntime(taskEnv);
    if (task === 'type-check') {
        await typeCheck(runtime, nuxtEntry, requireFromProject.resolve('vue-tsc/bin/vue-tsc.js'), taskEnv);
        return;
    }
    const nuxtArgs =
        task === 'build'
            ? ['build']
            : task === 'generate-static'
              ? ['generate']
              : ['preview', ...args];
    const secrets = task === 'preview'
        ? await prepareSourceSecrets(process.cwd(), taskEnv)
        : undefined;
    try {
        const startupEnv = task === 'preview'
            ? await prepareConvexBackend(process.cwd(), secrets!.env)
            : taskEnv;
        await run(runtime, [nuxtEntry, ...nuxtArgs], startupEnv);
    }
    finally { await secrets?.close(); }

    if (task === 'build' || task === 'generate-static') {
        const check = execPackageCommand(packageManager, [
            'tsx',
            'scripts/plugin-runtime/check-production-build.ts',
            '--mode',
            task === 'build' ? 'ssr' : 'static',
        ]);
        await run(check.command, check.args, taskEnv);
    }
}

const isDirectRun =
    process.argv[1] !== undefined &&
    resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));

if (isDirectRun) {
    const task = process.argv[2] as Task | undefined;
    if (!task || !['build', 'generate-static', 'type-check', 'preview'].includes(task)) {
        console.error(
            'Usage: nuxt-task.ts build|generate-static|type-check|preview'
        );
        process.exit(1);
    }
    runNuxtTask(task, process.env, process.argv.slice(3)).catch((error) => {
        console.error(error instanceof Error ? error.message : String(error));
        process.exit(1);
    });
}
