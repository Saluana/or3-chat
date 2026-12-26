import { availableParallelism } from 'node:os';

function git(...args: string[]) {
    const result = Bun.spawnSync(['git', ...args], { stdout: 'pipe', stderr: 'pipe' });
    if (result.exitCode !== 0) throw new Error(`Cannot identify test source: ${result.stderr.toString()}`);
    return result.stdout.toString().trim();
}

const extraArgs = process.argv.slice(2);
const hasExplicitWorkers = extraArgs.some(arg => arg === '--workers' || arg.startsWith('--workers=') || arg === '-j' || /^-j\d/.test(arg));
// Every test in chat-tools.spec.ts runs in its own browser context and IndexedDB
// with per-page route interception against the stateless harness server, so CI
// runs up to 2 Playwright workers and leaves a core for the Nuxt dev server.
// Local runs use one browser unless OR3_CHAT_TOOLS_WORKERS asks for more.
const defaultWorkers = process.env.OR3_CHAT_TOOLS_WORKERS
    ?? String(process.env.CI === 'true' ? Math.max(1, Math.min(2, availableParallelism() - 1)) : 1);
const workerArgs = hasExplicitWorkers ? [] : [`--workers=${defaultWorkers}`];

const child = Bun.spawn(['bunx', 'playwright', 'test', 'tests/e2e/chat-tools.spec.ts', ...workerArgs,
    '--reporter=line,./scripts/test/chat-tools-reporter.ts', '--output=test-results/chat-tools/browser',
    ...extraArgs], {
    stdout: 'inherit', stderr: 'inherit', env: { ...process.env,
        OPENROUTER_API_KEY: '', OR3_OPENROUTER_API_KEY: '', NUXT_OPENROUTER_API_KEY: '',
        OR3_CHAT_TOOLS_TEST_HARNESS: 'true', SSR_AUTH_ENABLED: 'false',
        OR3_SYNC_ENABLED: 'false', OR3_CLOUD_SYNC_ENABLED: 'false',
        OR3_STORAGE_ENABLED: 'false', OR3_CLOUD_STORAGE_ENABLED: 'false', OR3_BACKGROUND_STREAMING_ENABLED: 'false',
        PW_PORT: '3117', PW_SKIP_WEB_SERVER: 'false',
        OR3_CHAT_TOOLS_SOURCE_COMMIT: git('rev-parse', 'HEAD'),
        OR3_CHAT_TOOLS_SOURCE_DIRTY: String(!!git('status', '--porcelain')),
    },
});
process.exitCode = await child.exited;
