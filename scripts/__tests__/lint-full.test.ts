import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { expect, it } from 'vitest';
import { resolveConcurrency, workerEnvironment } from '../lint-full.mjs';

it('gives each worker a 6 GiB heap unless the caller chose one', () => {
    expect(workerEnvironment({}).NODE_OPTIONS).toBe('--max-old-space-size=6144');
    expect(workerEnvironment({ NODE_OPTIONS: '--no-warnings', KEPT: 'yes' }))
        .toEqual({ NODE_OPTIONS: '--no-warnings --max-old-space-size=6144', KEPT: 'yes' });
    const chosen = [
        '--max-old-space-size=8192', '--max_old_space_size=8192', '"--max-old-space-size=2048"',
        '--max-old-space-size-percentage=50',
    ];
    for (const option of chosen) {
        const env = { NODE_OPTIONS: `--no-warnings ${option}` };
        expect(workerEnvironment(env)).toEqual(env);
    }
});

it('runs one worker locally, two on large CI runners, and honours the override', () => {
    const gib = 1024 ** 3;
    expect(resolveConcurrency({}, 64 * gib, 12)).toBe(1);
    expect(resolveConcurrency({ CI: 'true' }, 16 * gib, 4)).toBe(2);
    expect(resolveConcurrency({ CI: 'true' }, 8 * gib, 4)).toBe(1);
    expect(resolveConcurrency({ CI: 'true' }, 16 * gib, 1)).toBe(1);
    expect(resolveConcurrency({ OR3_LINT_CONCURRENCY: '3' }, 8 * gib, 4)).toBe(3);
    expect(resolveConcurrency({ CI: 'true', OR3_LINT_CONCURRENCY: '1' }, 16 * gib, 4)).toBe(1);
    expect(resolveConcurrency({ OR3_LINT_CONCURRENCY: '0' }, 64 * gib, 12)).toBe(1);
});

it('checks every scope, nested paths and root files with zero warnings', () => {
    const root = mkdtempSync(join(tmpdir(), 'or3-lint-full-'));
    const runner = resolve('scripts/lint-full.mjs');
    const linkDirectory = mkdtempSync(join(tmpdir(), 'or3-lint-link-'));
    const env = { ...process.env, NODE_OPTIONS: '', OR3_LINT_CONCURRENCY: '2' };
    const cases = [
        ['app/a.js', 'appUnused'], ['server/b.js', 'serverUnused'],
        ['shared/c.js', 'sharedUnused'], ['audit-evidence/d.js', 'auditUnused'],
        ['modules/e.js', 'modulesUnused'], ['packages/or3-cloud/f.js', 'cloudUnused'],
        ['packages/hosted-billing/g.js', 'billingUnused'], ['packages/cloud-waitlist/h.js', 'waitlistUnused'],
        ['packages/plugin-sdk/src/alpha.ts', 'sdkAUnused'], ['packages/plugin-sdk/src/gamma.ts', 'sdkGUnused'],
        ['packages/plugin-sdk/src/north.ts', 'sdkNUnused'], ['packages/plugin-sdk/src/tool.ts', 'sdkTUnused'],
        ['packages/plugin-sdk/src/cli/entry.ts', 'sdkCliUnused'],
        ['packages/plugin-sdk/src/new-dir/entry.ts', 'sdkFutureUnused'],
        ['config.or3.ts', 'configUnused'], ['config.or3cloud.ts', 'cloudConfigUnused'],
        ['future/app/i.js', 'nestedUnused'], ['root.js', 'rootUnused'],
    ] as const;
    try {
        writeFileSync(join(root, 'eslint.config.mjs'), `export default [{ files: ['**/*.js', '**/*.ts'], rules: { 'no-unused-vars': 'warn' } }];\nconsole.log('heap:' + process.env.NODE_OPTIONS);\n`);
        for (const [path, name] of cases) {
            const file = join(root, path);
            mkdirSync(dirname(file), { recursive: true });
            writeFileSync(file, `const ${name} = 1;\n`);
        }
        writeFileSync(join(root, 'server/syntax.js'), 'const = ;\n');
        const failed = spawnSync(process.execPath, [runner], { cwd: root, env, encoding: 'utf8' });
        expect(failed.status).toBe(1);
        expect(failed.stdout).toContain('heap:--max-old-space-size=6144');
        const diagnostics = failed.stdout + failed.stderr;
        for (const [, name] of cases) expect(diagnostics.split(name)).toHaveLength(2);
        expect(diagnostics).toContain('Parsing error');
        for (const [path] of cases) writeFileSync(join(root, path), 'export const used = 1;\n');
        writeFileSync(join(root, 'server/syntax.js'), 'export const valid = 1;\n');
        // A symlinked invocation must still lint, not exit successfully having done nothing.
        const link = join(linkDirectory, 'lint-link.mjs');
        symlinkSync(runner, link);
        const passed = spawnSync(process.execPath, [link], { cwd: root, env, encoding: 'utf8' });
        expect(passed.status, passed.stdout + passed.stderr).toBe(0);
        expect(passed.stdout).toContain('Linted remaining files');
    } finally {
        rmSync(root, { recursive: true, force: true });
        rmSync(linkDirectory, { recursive: true, force: true });
    }
}, 30_000);
