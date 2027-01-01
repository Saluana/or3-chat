import { execFileSync } from 'node:child_process';
import { mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import {
    changedFiles, planChanges, relativeFile, resolveSelection, separateChecks, vitestArgs,
} from '../test/test-selection.mjs';

const source = 'app/utils/chat/messages.ts';
const unit = 'app/utils/chat/__tests__/messages.test.ts';
const integration = 'app/utils/chat/__tests__/cloud-attachments.integration.test.ts';
const script = 'scripts/__tests__/test-selection.test.ts';
const live = 'scripts/test/account-credentials.live.test.ts';
const registry = 'app/core/activity/registry.ts';
const timeline = 'app/core/activity/timeline.ts';
const activityUnit = 'app/core/activity/__tests__/activity-core.test.ts';
const activityIntegration = 'tests/integration/activity-source.integration.test.ts';
const present = () => true;
const policies = ['tests/unit/indexeddb-resilience-guard.test.ts', 'tests/unit/sync-tx-scope-usage.test.ts'];

describe('changed tests', () => {
    it('keeps staged, unstaged and untracked paths verbatim, including the old side of a move', () => {
        const root = mkdtempSync(join(tmpdir(), 'or3-selection-'));
        const git = (...args: string[]) => execFileSync('git', args, { cwd: root });
        try {
            // A Git hook can otherwise point the fixture at the caller's index.
            for (const key of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_COMMON_DIR']) {
                vi.stubEnv(key, undefined);
            }
            git('init', '-q');
            expect(changedFiles(root)).toEqual([]);
            writeFileSync(join(root, 'staged test.ts'), 'staged');
            writeFileSync(join(root, 'old.ts'), 'old');
            git('add', '--', 'staged test.ts', 'old.ts');
            renameSync(join(root, 'old.ts'), join(root, 'new\nname.ts'));
            writeFileSync(join(root, 'untracked.ts'), 'new');
            expect(changedFiles(root)).toEqual(['new\nname.ts', 'old.ts', 'staged test.ts', 'untracked.ts']);
            expect(relativeFile(root, join(root, 'staged test.ts'))).toBe('staged test.ts');
        } finally {
            vi.unstubAllEnvs();
            rmSync(root, { recursive: true, force: true });
        }
    });

    it('identifies independent runners even when the host plan widens', () => {
        expect(separateChecks([
            'package.json', 'packages/plugin-sdk/src/host.ts', 'packages/agent-link/test/provider.test.ts',
            'packages/agent-link/iroh-web/test/noise.test.mjs', 'packages/hosted-billing/tests/admin-support.test.ts',
            'tests/e2e/home-widget-containment.spec.ts', 'packages/or3-cloud/test/cli.test.ts',
        ])).toEqual([
            'Playwright (use the named E2E harness)', 'bun run test:hosted-billing',
            'npm test --prefix packages/agent-link', 'packages/or3-cloud checks',
        ]);
    });

    it('flags the opt-in projects and offline diagnostics outside host discovery', () => {
        expect(separateChecks(['tests/plugin-runtime/first-party/build.test.ts',
            'scripts/test/sqlite-wal-diagnostics.test.ts', 'scripts/test/run-admin-auth-e2e.ts'])).toEqual([
            'Playwright (use the named E2E harness)', 'bun test scripts/test/sqlite-wal-diagnostics.test.ts',
            'vitest.first-party.config.ts (trusted checkouts)',
        ]);
    });

    it('skips a clean tree and live-only changes, and targets discovered tests across projects', () => {
        expect(planChanges([]).mode).toBe('none');
        expect(planChanges([live]).mode).toBe('none');
        const plan = planChanges([unit, script, live], present);
        expect(resolveSelection(plan, [unit, integration, script], [])).toMatchObject({
            mode: 'direct', files: [unit, script],
        });
        expect(resolveSelection(plan, [unit], []).mode).toBe('full');
    });

    it.each([
        'vitest.config.ts', 'nuxt.config.ts', 'tsconfig.json', 'package.json', 'bun.lock',
        'tests/setup.ts', 'tests/stubs/nuxt-app.ts', 'tests/integration/runtime-credentials.test.ts',
        'shared/config/app-defaults.ts', 'packages/plugin-sdk/src/index.ts', 'app/db/client.ts',
        'app/utils/index.ts', 'app/utils/chat/__tests__/fixtures.ts', 'app/plugins/example.ts',
        'server/plugins/01.site-settings.ts', 'server/middleware/session.ts', 'server/utils/index.ts',
        'server/utils/chat/__tests__/setup.ts', 'scripts/test/fixtures/helper.ts', 'scripts/release/check.ts',
        'app/composables/_registry.ts', 'app/components/chat/chat.d.ts', 'app/core/activity/setup.ts',
        'scripts/test/versioned-browser.config.ts', 'unknown/path.ts', integration,
    ])('widens the entire selection for %s even alongside a recognized test', file => {
        expect(planChanges([unit, file], present)).toMatchObject({ mode: 'full', files: [] });
    });

    it('widens for deletions, cross-cutting sources, and unknown tests beside mapped sources', () => {
        expect(planChanges([unit, source], file => file !== source).mode).toBe('full');
        expect(planChanges([source, registry, unit]).mode).toBe('full');
        const plan = planChanges([unit, source]);
        expect(resolveSelection(plan, [script], [script], new Set([source])).mode).toBe('full');
    });

    it.each([
        'server/api/jobs/[id]/status.get.ts',
        'server/utils/chat/cloud-attachments.ts',
        'shared/chat/tool-ledger.ts',
        'app/components/ErrorRecovery.client.vue',
        registry,
        'app/composables/chat/useStreamAccumulator.ts',
        'app/utils/chat/cloud-attachments.ts',
        'scripts/theme-discovery.ts',
        'scripts/test/test-selection.mjs',
    ])('accepts the real preview input %s for Vitest import analysis', file => {
        expect(planChanges([file])).toMatchObject({ mode: 'related', sources: [file], files: [] });
    });

    it('requires every source to be mapped even when another source or broken transform yields hits', () => {
        const plan = planChanges([registry, timeline, script]);
        const discovered = [activityUnit, activityIntegration, script];
        expect(resolveSelection(plan, discovered, [activityUnit], new Set([registry]))).toMatchObject({
            mode: 'full', reason: expect.stringContaining(timeline), files: [],
        });
        expect(resolveSelection(plan, discovered, [], new Set([registry, timeline])).mode).toBe('full');
        expect(resolveSelection(planChanges([script, registry]), discovered, [script]).mode).toBe('full');
        expect(resolveSelection(plan, discovered, [activityIntegration, activityUnit], new Set([registry, timeline])))
            .toMatchObject({ mode: 'related', files: [activityUnit, activityIntegration, script, ...policies].sort() });
    });

    it('retains transitive and integration hits from Vitest together with changed tests', () => {
        const plan = planChanges([source, script, unit]);
        expect(resolveSelection(plan, [unit, integration, script], [unit, integration], new Set([source]))).toMatchObject({
            mode: 'related', files: [unit, integration, script, ...policies].sort(),
        });
    });

    it('keeps user filters restrictive, forwards flags and never re-narrows a full fallback', () => {
        const plan = planChanges([unit], present);
        const args = ['--bail=0', '--maxWorkers', '1'];
        const run = vitestArgs(plan, { list: false, args });
        expect(run[0]).toBe('run');
        expect(run).toContain(unit);
        expect(run).not.toContain('--passWithNoTests');
        expect(run).toContain('--project=!live');
        expect(run.slice(-args.length)).toEqual(args);
        const filtered = vitestArgs(plan, { filtered: true, args: [script], since: 'main' });
        expect(filtered).toContain('--changed=main');
        expect(filtered).toContain('--passWithNoTests=false');
        expect(filtered).not.toContain(unit);
        expect(filtered).toContain(script);
        const optIn = vitestArgs(plan, { filtered: true, args: [script, '--passWithNoTests'], passWithNoTests: true });
        expect(optIn).toContain('--passWithNoTests');
        expect(optIn).not.toContain('--passWithNoTests=false');
        const list = vitestArgs(planChanges([integration], present), { list: true, args, since: 'main' });
        expect(list.slice(0, 2)).toEqual(['list', '--filesOnly']);
        expect(list).not.toContain(integration);
        expect(list.some(arg => arg.startsWith('--changed'))).toBe(false);
        const fallback = vitestArgs(planChanges([registry, source]), { filtered: true, args: [script], since: 'main' });
        expect(fallback).toContain(script);
        expect(fallback).toContain('--project=!live');
        expect(fallback.some(arg => arg.startsWith('--changed'))).toBe(false);
    });
});
