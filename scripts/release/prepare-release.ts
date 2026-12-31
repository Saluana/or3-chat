#!/usr/bin/env bun

import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { readDockerLock } from '../docker/profile-lock.mjs';
import {
    assertCleanStatus,
    assertReleaseVersionContract,
    isRegistryNotFound,
    releaseCheckEnvironment,
} from './release-preflight-core';

type CommandResult = { exitCode: number; stdout: string; stderr: string };

const root = resolve(import.meta.dir, '../..');
const args = process.argv.slice(2);
const requestedIndex = args.indexOf('--version');
const requested = requestedIndex >= 0 ? args[requestedIndex + 1] : undefined;
if (requestedIndex >= 0 && (!requested || requested.startsWith('--'))) {
    throw new Error('--version requires an exact stable version.');
}
const registry = args.includes('--registry');
const full = args.includes('--full');
const repository = args.includes('--repository');
const known = new Set(['--version', '--registry', '--full', '--repository']);
for (let index = 0; index < args.length; index += 1) {
    const value = args[index]!;
    if (!known.has(value) && args[index - 1] !== '--version') throw new Error(`Unknown release preparation option ${value}.`);
}

async function command(command: string, commandArgs: string[], options: { quiet?: boolean; env?: Record<string, string>; isolated?: boolean } = {}): Promise<CommandResult> {
    const child = Bun.spawn([command, ...commandArgs], {
        cwd: root,
        stdout: 'pipe',
        stderr: 'pipe',
        env: options.isolated ? { ...releaseCheckEnvironment(process.env), ...options.env } : { ...process.env, ...options.env },
    });
    const [stdout, stderr, exitCode] = await Promise.all([
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
        child.exited,
    ]);
    if (!options.quiet) {
        if (stdout) process.stdout.write(stdout);
        if (stderr) process.stderr.write(stderr);
    }
    return { exitCode, stdout, stderr };
}

async function requireCommand(label: string, executable: string, commandArgs: string[], env?: Record<string, string>) {
    console.log(`\n[release:prepare] ${label}`);
    const startedAt = Date.now();
    const result = await command(executable, commandArgs, { env, isolated: true });
    const elapsedMs = Date.now() - startedAt;
    timings[label] = elapsedMs;
    console.log(`[release:prepare] ${label} completed in ${(elapsedMs / 1000).toFixed(1)}s`);
    if (result.exitCode !== 0) throw new Error(`${label} failed with exit ${result.exitCode}.`);
}

const timings: Record<string, number> = {};

const rootPackage = JSON.parse(await readFile(resolve(root, 'package.json'), 'utf8')) as { version: string };
const cloudPackage = JSON.parse(await readFile(resolve(root, 'packages/or3-cloud/package.json'), 'utf8')) as { version: string };
const lock = JSON.parse(await readFile(resolve(root, 'package-lock.json'), 'utf8')) as {
    version?: string;
    packages?: Record<string, { version?: string }>;
};
const launchLock = await readDockerLock(root, 'clerk-sqlite-s3') as {
    version?: string;
    packages?: Record<string, { version?: string }>;
};
const cli = await readFile(resolve(root, 'packages/or3-cloud/src/package-info.ts'), 'utf8');
const cliVersion = cli.match(/PACKAGE_VERSION\s*=\s*'([^']+)'/)?.[1];
const version = requested ?? cloudPackage.version;
assertReleaseVersionContract({
    requested: version,
    root: rootPackage.version,
    lock: lock.version,
    lockRoot: lock.packages?.['']?.version,
    launchLock: launchLock.version,
    launchLockRoot: launchLock.packages?.['']?.version,
    cloud: cloudPackage.version,
    cli: cliVersion,
});

const status = await command('git', ['status', '--porcelain=v1', '--untracked-files=all'], { quiet: true });
if (status.exitCode !== 0) throw new Error(status.stderr || 'Could not inspect Git status.');
assertCleanStatus(status.stdout);
const source = await command('git', ['rev-parse', 'HEAD'], { quiet: true });
if (source.exitCode !== 0 || !/^[0-9a-f]{40}\n?$/.test(source.stdout)) throw new Error('Could not resolve the release source commit.');
const sourceSha = source.stdout.trim();

const localTag = await command('git', ['show-ref', '--verify', '--quiet', `refs/tags/v${version}`], { quiet: true });
if (localTag.exitCode === 0) throw new Error(`Git tag v${version} already exists locally.`);
if (localTag.exitCode !== 1) throw new Error('Could not inspect local release tags.');
if (registry) {
    const remoteTag = await command('git', ['ls-remote', '--tags', 'origin', `refs/tags/v${version}`], { quiet: true });
    if (remoteTag.exitCode !== 0) throw new Error(remoteTag.stderr || 'Could not inspect remote release tags.');
    if (remoteTag.stdout.trim()) throw new Error(`Git tag v${version} already exists on origin.`);

    const npm = await command('npm', ['view', `@or3/cloud@${version}`, 'version'], { quiet: true });
    if (npm.exitCode === 0) throw new Error(`@or3/cloud@${version} already exists on npm.`);
    if (!isRegistryNotFound(`${npm.stdout}\n${npm.stderr}`)) throw new Error(`Could not prove npm version ${version} is unused: ${npm.stderr.trim()}`);

    const image = await command('docker', ['manifest', 'inspect', `ghcr.io/saluana/or3-chat:${version}`], { quiet: true });
    if (image.exitCode === 0) throw new Error(`ghcr.io/saluana/or3-chat:${version} already exists.`);
    if (!isRegistryNotFound(`${image.stdout}\n${image.stderr}`)) throw new Error(`Could not prove GHCR version ${version} is unused: ${image.stderr.trim()}`);
}

type RepositoryFinding = {
    code: string;
    severity: 'blocker' | 'warning' | 'info';
    message: string;
    remedy?: string;
};

type RepositoryReadiness = {
    repository: string | null;
    defaultBranch: string | null;
    actionsEnabled: boolean | null;
    pushPermission: boolean | null;
    adminPermission: boolean | null;
    requiredWorkflowState: string | null;
    candidateWorkflowState: string | null;
    requiredWorkflowOnDefault: boolean | null;
    candidateWorkflowOnDefault: boolean | null;
    runnerCount: number | null;
    latestCandidateRun: { status: string | null; conclusion: string | null; url: string | null } | null;
    findings: RepositoryFinding[];
    unknown: string[];
};

/** Reads a workflow file from the default branch and returns its text, or null when unavailable. */
async function defaultBranchWorkflowText(slug: string, branch: string, path: string): Promise<string | null> {
    const result = await ghApi([`repos/${slug}/contents/${path}?ref=${encodeURIComponent(branch)}`]);
    if (!result.ok) return null;
    const data = result.data as { content?: unknown; encoding?: unknown };
    if (typeof data.content !== 'string') return null;
    try {
        return Buffer.from(data.content, data.encoding === 'base64' ? 'base64' : 'utf8').toString('utf8');
    } catch {
        return null;
    }
}

async function ghApi(pathArgs: string[]): Promise<{ ok: true; data: unknown } | { ok: false; detail: string }> {
    const result = await command('gh', ['api', ...pathArgs], { quiet: true });
    if (result.exitCode !== 0) return { ok: false, detail: (result.stderr || result.stdout).trim() };
    try {
        return { ok: true, data: JSON.parse(result.stdout) };
    } catch {
        return { ok: false, detail: 'GitHub returned unreadable JSON.' };
    }
}

/**
 * Read-only repository readiness (R10.AC1). Never changes settings, billing,
 * dispatch, or workflows; unavailable capacity/billing data is reported as
 * unknown rather than assumed available.
 */
async function inspectRepositoryReadiness(): Promise<RepositoryReadiness> {
    const readiness: RepositoryReadiness = {
        repository: null,
        defaultBranch: null,
        actionsEnabled: null,
        pushPermission: null,
        adminPermission: null,
        requiredWorkflowState: null,
        candidateWorkflowState: null,
        requiredWorkflowOnDefault: null,
        candidateWorkflowOnDefault: null,
        runnerCount: null,
        latestCandidateRun: null,
        findings: [],
        unknown: [],
    };
    function blocker(code: string, message: string, remedy: string) {
        readiness.findings.push({ code, severity: 'blocker', message, remedy });
    }
    const remote = await command('git', ['remote', 'get-url', 'origin'], { quiet: true });
    const slug = remote.exitCode === 0
        ? remote.stdout.trim().match(/github\.com[:/](.+?)(?:\.git)?$/)?.[1] ?? null
        : null;
    readiness.repository = slug;
    if (!slug) {
        blocker('repository-remote-unknown',
            'Could not resolve a GitHub repository from the origin remote.',
            'Set the origin remote to the intended GitHub repository, then re-run with --repository.');
        return readiness;
    }

    const auth = await command('gh', ['auth', 'status'], { quiet: true });
    if (auth.exitCode !== 0) {
        blocker('repository-auth-missing',
            'The GitHub CLI is not authenticated, so workflow registration and permissions cannot be verified.',
            'Run `gh auth login` with a token that can read repository actions and then re-check. Do not tag or publish until readiness is verified.');
        readiness.unknown.push('workflow registration, required permissions, and CI capacity');
        return readiness;
    }

    const repo = await ghApi([`repos/${slug}`]);
    if (!repo.ok) {
        blocker('repository-unreadable',
            `Could not read repository ${slug}: ${repo.detail}`,
            'Confirm the repository exists and the authenticated account can read it.');
        return readiness;
    }
    const repoData = repo.data as {
        default_branch?: string;
        archived?: boolean;
        disabled?: boolean;
        permissions?: { push?: boolean; admin?: boolean };
    };
    readiness.defaultBranch = repoData.default_branch ?? null;
    readiness.pushPermission = repoData.permissions?.push ?? null;
    readiness.adminPermission = repoData.permissions?.admin ?? null;
    if (repoData.archived || repoData.disabled) {
        blocker('repository-inactive',
            `Repository ${slug} is archived or disabled; release workflows cannot run.`,
            'Use the active release repository or restore it before qualifying this version.');
    }
    if (readiness.pushPermission === false) {
        blocker('repository-push-permission-missing',
            'The authenticated account cannot push to this repository, so the release tag cannot be published.',
            'Authenticate a token with write access to the release repository.');
    }

    const permissions = await ghApi([`repos/${slug}/actions/permissions`]);
    if (permissions.ok) {
        readiness.actionsEnabled = (permissions.data as { enabled?: boolean }).enabled ?? null;
        if (readiness.actionsEnabled === false) {
            blocker('repository-actions-disabled',
                'GitHub Actions is disabled for this repository, so candidate and tag workflows cannot run.',
                'Enable Actions in repository settings, then re-run readiness. Do not publish manually.');
        }
    } else {
        readiness.unknown.push('repository Actions enablement');
    }

    const workflowPolicies = [
        {
            role: 'required', path: '.github/workflows/release-cloud.yml', label: 'tag release workflow',
            registrationRemedy: 'Merge the release workflow to the default branch before tagging.',
            inactiveLabel: 'tag release workflow', inactiveRemedy: 'Re-enable the workflow in repository Actions settings.',
            trigger: /tags:/, triggerCode: 'trigger-missing',
            triggerMessage: 'The tag release workflow on the default branch does not declare a tag push trigger.',
            triggerRemedy: 'Restore the tag trigger in .github/workflows/release-cloud.yml before tagging.',
            when: 'before tagging',
        },
        {
            role: 'candidate', path: '.github/workflows/release-cloud-candidate.yml', label: 'qualification workflow',
            registrationRemedy: 'Merge the candidate workflow to the default branch before qualifying a version.',
            inactiveLabel: 'candidate workflow', inactiveRemedy: 'Re-enable the candidate workflow before qualifying a version.',
            trigger: /workflow_dispatch:/, triggerCode: 'dispatch-missing',
            triggerMessage: 'The qualification workflow on the default branch is not dispatchable (no workflow_dispatch trigger).',
            triggerRemedy: 'Restore the workflow_dispatch trigger in .github/workflows/release-cloud-candidate.yml before qualifying a version.',
            when: 'before qualifying a version',
        },
    ] as const;
    const workflows = await ghApi([`repos/${slug}/actions/workflows?per_page=100`]);
    if (workflows.ok) {
        const list = (workflows.data as { workflows?: Array<{ path?: string; state?: string }> }).workflows ?? [];
        for (const policy of workflowPolicies) {
            const state = list.find(workflow => workflow.path === policy.path)?.state ?? null;
            readiness[`${policy.role}WorkflowState`] = state;
            if (state === null) {
                blocker(`repository-${policy.role}-workflow-missing`,
                    `The ${policy.label} (${policy.path}) is not registered on the default branch.`, policy.registrationRemedy);
            } else if (state !== 'active') {
                blocker(`repository-${policy.role}-workflow-inactive`,
                    `The ${policy.inactiveLabel} is registered but not active (state: ${state}).`, policy.inactiveRemedy);
            }
        }
    } else {
        readiness.unknown.push('default-branch workflow registration');
    }

    // Verify the default branch contains the expected trigger as well as a registration.
    if (readiness.defaultBranch) {
        for (const policy of workflowPolicies) {
            const file = await defaultBranchWorkflowText(slug, readiness.defaultBranch, policy.path);
            readiness[`${policy.role}WorkflowOnDefault`] = file !== null;
            if (file === null) {
                blocker(`repository-${policy.role}-workflow-content-missing`,
                    `The ${policy.label} is not present on the default branch (${readiness.defaultBranch}) or could not be read.`,
                    `Merge ${policy.path} to the default branch ${policy.when}.`);
            } else if (!policy.trigger.test(file)) {
                blocker(`repository-${policy.role}-workflow-${policy.triggerCode}`, policy.triggerMessage, policy.triggerRemedy);
            }
        }
    } else {
        readiness.unknown.push('default-branch workflow contents');
    }

    const runners = await ghApi([`repos/${slug}/actions/runners`]);
    if (runners.ok) {
        readiness.runnerCount = (runners.data as { total_count?: number }).total_count ?? null;
    } else {
        readiness.unknown.push('runner availability');
    }

    const runs = await command('gh', [
        'run', 'list', '--repo', slug, '--workflow', 'release-cloud-candidate.yml',
        '--limit', '1', '--json', 'status,conclusion,url',
    ], { quiet: true });
    if (runs.exitCode === 0) {
        try {
            const list = JSON.parse(runs.stdout) as Array<{ status?: string; conclusion?: string; url?: string }>;
            const latest = list[0];
            readiness.latestCandidateRun = latest
                ? { status: latest.status ?? null, conclusion: latest.conclusion ?? null, url: latest.url ?? null }
                : null;
        } catch {
            readiness.unknown.push('latest candidate run evidence');
        }
    } else {
        readiness.unknown.push('latest candidate run evidence');
    }
    readiness.unknown.push('GitHub Actions billing/capacity');
    return readiness;
}

const reportDirectory = resolve(root, 'output/release');
const repositoryReadiness = repository ? await inspectRepositoryReadiness() : undefined;
if (repositoryReadiness) {
    console.log('\n[release:prepare] Repository readiness (read-only)');
    console.log(`  repository: ${repositoryReadiness.repository ?? 'unknown'}`);
    console.log(`  default branch: ${repositoryReadiness.defaultBranch ?? 'unknown'}`);
    console.log(`  Actions enabled: ${repositoryReadiness.actionsEnabled ?? 'unknown'}`);
    console.log(`  push permission: ${repositoryReadiness.pushPermission ?? 'unknown'}`);
    console.log(`  tag workflow state: ${repositoryReadiness.requiredWorkflowState ?? 'unknown'}`);
    console.log(`  candidate workflow state: ${repositoryReadiness.candidateWorkflowState ?? 'unknown'}`);
    console.log(`  tag workflow on default branch: ${repositoryReadiness.requiredWorkflowOnDefault ?? 'unknown'}`);
    console.log(`  candidate workflow on default branch: ${repositoryReadiness.candidateWorkflowOnDefault ?? 'unknown'}`);
    console.log(`  registered runners: ${repositoryReadiness.runnerCount ?? 'unknown'}`);
    console.log(`  latest candidate run: ${repositoryReadiness.latestCandidateRun
        ? `${repositoryReadiness.latestCandidateRun.status ?? 'unknown'}/${repositoryReadiness.latestCandidateRun.conclusion ?? 'unknown'} ${repositoryReadiness.latestCandidateRun.url ?? ''}`.trim()
        : 'unknown'}`);
    for (const finding of repositoryReadiness.findings) {
        console.log(`  [${finding.severity}] ${finding.code}: ${finding.message}${finding.remedy ? ` — ${finding.remedy}` : ''}`);
    }
    for (const unknown of repositoryReadiness.unknown) console.log(`  [unknown] ${unknown} could not be verified`);

    // Persist the readiness report before any expensive work so a blocking exit
    // still leaves a durable record of what was observed.
    await mkdir(reportDirectory, { recursive: true });
    await writeFile(resolve(reportDirectory, 'repository-readiness.json'), `${JSON.stringify(repositoryReadiness, null, 2)}\n`, 'utf8');
    const repositoryBlockers = repositoryReadiness.findings.filter((finding) => finding.severity === 'blocker');
    if (repositoryBlockers.length > 0) {
        for (const finding of repositoryBlockers) {
            console.error(`  [blocker] ${finding.code}: ${finding.message}${finding.remedy ? ` — ${finding.remedy}` : ''}`);
        }
        console.error(`Repository readiness reported ${repositoryBlockers.length} blocker(s); refusing to run expensive release checks.`);
        process.exit(1);
    }
}

const dotenvFiles = (await readdir(root)).filter(name => /^\.env(?:\.|$)/.test(name) && name !== '.env.example');
if (dotenvFiles.length) throw new Error(`Release preparation requires a worktree without dotenv files: ${dotenvFiles.join(', ')}.`);
await mkdir('/tmp/or3-build/storage', { recursive: true });
const fixedProfile = releaseCheckEnvironment(process.env);

if (full) {
    await requireCommand('Populated workspace performance gate', 'bun', ['run', 'scripts/performance/compare-populated-workspace.ts'], fixedProfile);
}
await requireCommand('Default registry-clean lock contract', 'bun', ['run', 'scripts/release/check-lock-drift.mjs'], { OR3_DOCKER_PROFILE: 'basic-sqlite-fs' });
await requireCommand('Launch registry-clean lock contract', 'bun', ['run', 'scripts/release/check-lock-drift.mjs'], { OR3_DOCKER_PROFILE: 'clerk-sqlite-s3' });
await requireCommand('Offline backup inspection profile', 'bun', ['run', 'scripts/docker/prepare-backup-inspection.mjs'], { OR3_DOCKER_PROFILE: 'basic-sqlite-fs' });
await requireCommand(
    'Cloud version and provider contract',
    'bun',
    ['run', 'scripts/release/check-cloud-package.mjs', ...(registry ? ['--registry'] : [])],
);
// Build and typecheck the CLI once before launching parallel test/pack/docs checks
// so concurrent readers never race on packages/or3-cloud/dist.
await requireCommand('Cloud CLI typecheck and build', 'bun', ['run', '--cwd', 'packages/or3-cloud', 'typecheck']);
await requireCommand('Cloud CLI bundle build', 'bun', ['run', '--cwd', 'packages/or3-cloud', 'build']);

// Independent heavy verification lanes may run concurrently once workspace-mutating
// setup steps above have completed. Each command buffers output until completion
// so logs remain readable without interleaving. Together they need more memory
// than a developer machine should give up, so only CI runs them in parallel by
// default. OR3_PREPARE_PARALLEL=true or false overrides that.
const verificationLanes = [
    () => requireCommand('Cloud CLI package checks', 'bun', ['run', '--cwd', 'packages/or3-cloud', 'test:prepared']),
    async () => {
        await requireCommand('Clean fixed-profile production typecheck', 'bun', ['run', 'type-check'], {
            ...fixedProfile,
            NODE_OPTIONS: fixedProfile.NODE_OPTIONS || '--max-old-space-size=6144',
        });
        // check:docs reads .nuxt/tsconfig.app.json and .nuxt/nuxt.d.ts; run after
        // type-check finishes preparing .nuxt so parallel CI lanes never race on it.
        await requireCommand('Documentation and packed CLI checks', 'bun', ['run', 'check:docs']);
    },
    async () => {
        await requireCommand('Plugin compatibility inventory', 'bun', ['run', 'plugin-runtime:compatibility:check']);
        await requireCommand(
            'Release guardrail tests',
            'bunx',
            ['vitest', 'run', 'scripts/__tests__/release-preflight.test.ts', '--reporter=dot'],
        );
        await requireCommand('Cloud tarball dry run', 'bun', ['run', '--cwd', 'packages/or3-cloud', 'pack:check']);
    },
];
const parallel = process.env.OR3_PREPARE_PARALLEL === 'true'
    || (process.env.CI === 'true' && process.env.OR3_PREPARE_PARALLEL !== 'false');
if (parallel) await Promise.all(verificationLanes.map(lane => lane()));
else for (const lane of verificationLanes) await lane();
if (full) {
    await requireCommand('Complete host test suite', 'bun', ['run', 'test:full'], fixedProfile);
    await requireCommand('OR3 skills package tests', 'bun', ['run', '--cwd', 'packages/or3-skills', 'test:all'], fixedProfile);
    await requireCommand('Cloud browser harnesses', 'bun', ['run', 'test:e2e:cloud'], fixedProfile);
    await requireCommand('Fixed-profile SSR production build', 'bun', ['run', 'build'], fixedProfile);
    await requireCommand('SSR production artifact budgets', 'bun', ['run', 'performance:production-build:check'], fixedProfile);
}

await mkdir(reportDirectory, { recursive: true });
const report = {
    schemaVersion: 1,
    kind: 'or3-release-preflight',
    version,
    sourceSha,
    fixedProfile: 'basic-auth+sqlite+fs',
    registryChecked: registry,
    repositoryChecked: repository,
    repositoryReadiness,
    fullChecks: full,
    timingsMs: timings,
    completedAt: new Date().toISOString(),
};
await writeFile(resolve(reportDirectory, 'preflight.json'), `${JSON.stringify(report, null, 2)}\n`, 'utf8');
console.log(`\nOR3 release preparation passed for ${version} at ${sourceSha}.`);
