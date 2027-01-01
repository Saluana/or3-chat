import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { dirname, relative, resolve, sep } from 'node:path';

function gitPaths(root, args) {
    return execFileSync('git', args, { cwd: root, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 })
        .split('\0').filter(Boolean);
}

export function changedFiles(root, since) {
    // Keep both sides of renames. A removed dependency has no edge to follow
    // in today's module graph, even when the destination is a known test.
    const files = gitPaths(root, [
        'status', '--porcelain=v1', '-z', '--no-renames', '--untracked-files=all',
    ]).map(entry => entry.slice(3));
    if (since) {
        files.push(...gitPaths(root, [
            'diff', '--name-only', '--no-renames', '-z', '--end-of-options', `${since}...HEAD`, '--',
        ]));
    }
    return [...new Set(files)].sort();
}

export function relativeFile(root, file) {
    return relative(root, resolve(root, file)).split(sep).join('/');
}

// A full host run still cannot exercise independent package or browser runners.
export function separateChecks(files) {
    const checks = new Set();
    for (const file of files) {
        if (file.startsWith('tests/e2e/') || /^scripts\/test\/.*e2e.*\.ts$/.test(file)) {
            checks.add('Playwright (use the named E2E harness)');
        }
        if (file === 'scripts/test/sqlite-wal-diagnostics.test.ts') checks.add('bun test ' + file);
        if (file.startsWith('tests/plugin-runtime/first-party/')) checks.add('vitest.first-party.config.ts (trusted checkouts)');
        const dir = file.match(/^packages\/([^/]+)\//)?.[1];
        if (!dir || file.startsWith('packages/plugin-sdk/src/')) continue;
        if (dir === 'hosted-billing') checks.add('bun run test:hosted-billing');
        else if (dir === 'agent-link' || dir === 'agent-connector') checks.add(`npm test --prefix packages/${dir}`);
        else checks.add(`packages/${dir} checks`);
    }
    return [...checks].sort();
}

function full(reason) {
    return { mode: 'full', reason, files: [] };
}

function isLocalSource(file) {
    // Startup hooks, generated inputs and fixtures can affect tests without
    // an import edge. Keep those and shared entry points on the full path.
    if (/^(server\/(middleware|plugins)|scripts\/(release|docker))\//.test(file) ||
        /(^|\/)(__[^/]+__|fixtures|tests|migrations|generated|config)\//.test(file) ||
        /(^|[/.])(index|setup|config|generated|types|d|spec|test|_registry)\.[^.]+$/.test(file)) {
        return false;
    }
    return /^(server|shared|app\/(utils|components|core|composables))\/.+\.ts$/.test(file) ||
        /^app\/components\/.+\.vue$/.test(file) ||
        /^scripts\/.+\.(ts|m?js)$/.test(file);
}

export function planChanges(files, exists = existsSync) {
    const tests = [];
    const sources = [];
    for (const file of files) {
        if (file.endsWith('.live.test.ts')) continue;
        if (!exists(file)) return full(`deleted or moved file: ${file}`);
        if (file.startsWith('tests/integration/') || file.endsWith('.integration.test.ts')) {
            return full(`integration change: ${file}`);
        }
        if (file.endsWith('.test.ts') && !file.startsWith('-')) {
            tests.push(file);
            continue;
        }
        if (!isLocalSource(file)) return full(`shared configuration or unclassified change: ${file}`);
        if (sources.length && dirname(file) !== dirname(sources[0])) {
            return full('source changes span multiple directories');
        }
        sources.push(file);
    }
    if (sources.length) return {
        mode: 'related', reason: `Vitest imports of ${sources.join(', ')}`, sources, files: tests,
    };
    if (tests.length) return { mode: 'direct', reason: 'only test files changed', files: tests };
    return { mode: 'none', reason: files.length ? 'only live tests changed' : 'clean working tree', files: [] };
}

export function resolveSelection(plan, discovered, related, dependencies = new Set()) {
    if (plan.mode === 'full' || plan.mode === 'none') return plan;
    const known = new Set(discovered);
    const missing = plan.files.find(file => !known.has(file));
    if (missing) return full(`test outside non-live discovery: ${missing}`);
    if (plan.mode === 'direct') return plan;
    // Vitest includes broken transforms in related results even for an
    // unrelated change. Check each input against the actual graph as well.
    const unmapped = plan.sources.find(file => !dependencies.has(file));
    if (unmapped) return full(`no Vitest import matches for ${unmapped}`);
    if (!related.length) return full('no related tests found');
    // These policies read app sources from disk. They have no import edge.
    const policies = plan.sources.some(file => file.startsWith('app/')) ? [
        'tests/unit/indexeddb-resilience-guard.test.ts',
        'tests/unit/sync-tx-scope-usage.test.ts',
    ] : [];
    return { ...plan, files: [...new Set([...plan.files, ...related, ...policies])].sort() };
}

export function vitestArgs(plan, options) {
    const { list, args, filtered, since, passWithNoTests } = options;
    const defaults = list ? ['list', '--filesOnly'] : [
        'run', '--reporter=dot', '--silent=passed-only', '--hideSkippedTests',
    ];
    // Positional Vitest filters are ORed. Appending our selections to a
    // user's filter would silently broaden it, so keep the native intersection.
    const changed = filtered && plan.mode !== 'full';
    const targets = changed
        ? [since ? `--changed=${since}` : '--changed'] : plan.files;
    // Vitest otherwise defaults to a successful empty run with --changed.
    if (changed && !list && passWithNoTests === undefined) defaults.push('--passWithNoTests=false');
    return [...defaults, ...targets, '--project=!live', ...args];
}
