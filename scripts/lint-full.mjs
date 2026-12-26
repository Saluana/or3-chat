import { spawn } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { createRequire } from 'node:module';
import { availableParallelism, totalmem } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

// ESLint retains each type-aware project for the lifetime of its process.
// Lint these high-memory scopes in separate processes, then lint the rest of
// the tree. Ordering largest-first (LPT) lets a two-worker pool on CI keep
// both workers busy while staying within runner RAM limits.
const scopes = [
    'app', 'server', 'packages/hosted-billing', 'shared',
    'packages/or3-cloud', 'audit-evidence', 'modules',
    'packages/cloud-waitlist',
    'packages/plugin-sdk/src/[a-f]*.ts', 'packages/plugin-sdk/src/[g-m]*.ts',
    'packages/plugin-sdk/src/[n-s]*.ts', 'packages/plugin-sdk/src/[t-z]*.ts',
    'packages/plugin-sdk/src/cli',
    'config.or3.ts', 'config.or3cloud.ts',
];
const require = createRequire(import.meta.url);
const eslint = join(dirname(require.resolve('eslint/package.json')), 'bin', 'eslint.js');

const ignoreArgs = scopes.flatMap(scope => [
    '--ignore-pattern', `./${scope}${scope.endsWith('.ts') ? '' : '/**'}`,
]);

const tasks = [
    ...scopes.map(scope => ({
        label: scope,
        args: [eslint, scope, '--no-error-on-unmatched-pattern', '--max-warnings=0'],
    })),
    {
        label: 'remaining files',
        args: [eslint, '.', ...ignoreArgs, '--max-warnings=0'],
    },
];

// Node's default heap is too small for the large type-aware scopes.
const heapOption = /--max[-_]old[-_]space[-_]size(?:[-_]percentage)?(?=[=\s"']|$)/;

export function workerEnvironment(env = process.env) {
    const nodeOptions = env.NODE_OPTIONS ?? '';
    if (heapOption.test(nodeOptions)) return env;
    return { ...env, NODE_OPTIONS: `${nodeOptions} --max-old-space-size=6144`.trim() };
}

// Each ESLint worker can use up to ~6 GiB, so local runs use one. CI runners
// with >= 12 GiB RAM (including 16 GiB ones) run two.
export function resolveConcurrency(env = process.env, memory = totalmem(), parallelism = availableParallelism()) {
    const override = Number.parseInt(env.OR3_LINT_CONCURRENCY ?? '', 10);
    if (Number.isInteger(override) && override > 0) return override;
    return env.CI === 'true' && memory >= 12 * 1024 ** 3 ? Math.max(1, Math.min(2, parallelism)) : 1;
}

function runScope(task) {
    return new Promise((resolvePromise) => {
        const startedAt = Date.now();
        const child = spawn(process.execPath, task.args, { env: workerEnvironment(), stdio: ['ignore', 'pipe', 'pipe'] });
        let stdout = '';
        let stderr = '';
        child.stdout.on('data', (chunk) => { stdout += String(chunk); });
        child.stderr.on('data', (chunk) => { stderr += String(chunk); });
        child.once('error', (error) => {
            resolvePromise({ task, elapsedMs: Date.now() - startedAt, status: 1, signal: null, error, stdout, stderr });
        });
        child.once('close', (status, signal) => {
            resolvePromise({ task, elapsedMs: Date.now() - startedAt, status, signal, error: null, stdout, stderr });
        });
    });
}

let nextIndex = 0;
let exitCode = 0;

async function worker() {
    while (nextIndex < tasks.length) {
        const task = tasks[nextIndex++];
        const result = await runScope(task);
        const seconds = (result.elapsedMs / 1000).toFixed(1);
        console.log(`Linted ${task.label} (${seconds}s)`);
        if (result.stdout) process.stdout.write(result.stdout);
        if (result.stderr) process.stderr.write(result.stderr);
        if (result.error || result.signal || result.status !== 0) {
            if (result.error) console.error(result.error.message);
            if (result.signal) console.error(`ESLint terminated by ${result.signal} while linting ${task.label}`);
            exitCode = 1;
        }
    }
}

// Importing this file (tests) must not start a lint. Compare real paths so that
// running it through a symlink can never pass without linting anything.
if (process.argv[1] && realpathSync(resolve(process.argv[1])) === realpathSync(fileURLToPath(import.meta.url))) {
    await Promise.all(Array.from({ length: Math.min(resolveConcurrency(), tasks.length) }, () => worker()));
    process.exitCode = exitCode;
}
