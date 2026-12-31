import { expect, spyOn, test } from 'bun:test';
import { appContentPolicy } from '../../../shared/security/content-policy';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { link, mkdir, mkdtemp, readFile, rename, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { verifyPublicApplication } from '../src/runtime/verification';
import { storageProbe } from '../../../scripts/release/smoke-deployment.mjs';
import { consumeRateLimit, provenanceStatement, validDashboardUpdateJob, validReleaseCheck, validStartInput } from '../assets/dashboard-operator.mjs';

const ASSET_ROOT = resolve(import.meta.dir, '../assets');
const RUNTIME_ENTRYPOINT = resolve(import.meta.dir, '../../../scripts/docker/runtime-entrypoint.mjs');
const DOCKERFILE = resolve(import.meta.dir, '../../../Dockerfile');
const DOCKERIGNORE = resolve(import.meta.dir, '../../../.dockerignore');
const CLOUD_SOURCE_DIR = resolve(import.meta.dir, '../src');
const DASHBOARD_OPERATOR = resolve(ASSET_ROOT, 'dashboard-operator.mjs');
const RELEASE_WORKFLOW = resolve(import.meta.dir, '../../../.github/workflows/release-cloud.yml');
const DEVELOPMENT_WORKFLOW = resolve(import.meta.dir, '../../../.github/workflows/tests.yml');
const EXTENDED_WORKFLOW = resolve(import.meta.dir, '../../../.github/workflows/extended-validation.yml');
const DEV_COMPOSE = resolve(import.meta.dir, '../../../compose.dev.yaml');
const CANDIDATE_WORKFLOW = resolve(import.meta.dir, '../../../.github/workflows/release-cloud-candidate.yml');
const CANDIDATE_RECEIPT = resolve(import.meta.dir, '../../../scripts/release/candidate-receipt.mjs');
const ROOT_MANIFEST = resolve(import.meta.dir, '../../../package.json');
const BROWSER_SMOKE = resolve(import.meta.dir, '../../../scripts/release/smoke-browser.mjs');
const DOCKER_SMOKE = resolve(import.meta.dir, '../../../scripts/release/smoke-create-docker.mjs');
const DASHBOARD_UPDATE_CARD = resolve(import.meta.dir, '../../../app/components/admin/system/AdminSystemUpdateCard.vue');

function asset(name: string): string {
  return readFileSync(resolve(ASSET_ROOT, name), 'utf8');
}

type WorkflowStep = {
  id?: string;
  if?: string;
  run?: string;
  shell?: string;
  uses?: string;
  with?: Record<string, string>;
  env?: Record<string, string>;
};

function parseWorkflow(yaml: string) {
  type Permissions = Record<string, string>;
  type Job = {
    if?: string;
    needs?: string | string[];
    permissions?: Permissions;
    env?: Record<string, string>;
    outputs?: Record<string, string>;
    steps: WorkflowStep[];
  };
  return Bun.YAML.parse(yaml) as { permissions: Permissions; jobs: Record<string, Job> };
}

// Only expand the three input-free setup actions. Their only nesting is the
// shared Bun restore inside install-dependencies. Guards apply to the whole call.
function expandSetup(steps: WorkflowStep[], parent?: string): WorkflowStep[] {
  return steps.flatMap(step => {
    if (!step.uses?.startsWith('./')) return [step];
    const path = step.uses;
    expect(path).toMatch(/^\.\/\.github\/actions\/(install-dependencies|setup-bun-cache|setup-chromium)$/);
    if (parent) {
      expect(parent).toBe('./.github/actions/install-dependencies');
      expect(path).toBe('./.github/actions/setup-bun-cache');
    }
    expect(Object.keys(step).filter(key => !['name', 'uses', 'if'].includes(key))).toEqual([]);
    const file = resolve(import.meta.dir, '../../..', path, 'action.yml');
    const action = Bun.YAML.parse(readFileSync(file, 'utf8')) as { runs: { using: string; steps: WorkflowStep[] } };
    expect(Object.keys(action).sort()).toEqual(['description', 'name', 'runs']);
    const { runs } = action;
    expect(runs.using).toBe('composite');
    for (const child of runs.steps) {
      expect(Object.keys(child).filter(key => !['name', 'id', 'if', 'uses', 'with', 'shell', 'run'].includes(key))).toEqual([]);
      if (child.run) expect(child.shell).toBe('bash');
    }
    const expanded = expandSetup(runs.steps, path);
    expect(expanded).toHaveLength(path.endsWith('/setup-bun-cache') ? 2 : 4);
    if (step.if === undefined) return expanded;
    return expanded.map(child => {
      expect(child.if).toBeUndefined();
      return { ...child, if: step.if };
    });
  });
}

/** All CLI modules in path order: contracts are about the shipped code, not its file layout. */
function cloudCliSource(): string {
  const read = (directory: string): string[] =>
    readdirSync(directory, { withFileTypes: true })
      .sort((left, right) => left.name.localeCompare(right.name))
      .flatMap((entry) => (entry.isDirectory()
        ? read(resolve(directory, entry.name))
        : entry.name.endsWith('.ts') ? [readFileSync(resolve(directory, entry.name), 'utf8')] : []));
  return read(CLOUD_SOURCE_DIR).join('\n');
}

function cloudModule(relativePath: string): string {
  return readFileSync(resolve(CLOUD_SOURCE_DIR, relativePath), 'utf8');
}

async function inDisposableDeployment(check: (directory: string) => Promise<void>) {
  const directory = await mkdtemp(resolve(tmpdir(), 'or3-assets-'));
  try { await check(directory); } finally { await rm(directory, { recursive: true, force: true }); }
}

test('Caddyfile sets the full security header set inside the site block', () => {
  const caddyfile = asset('Caddyfile');
  const siteBlock = caddyfile.slice(caddyfile.indexOf('{'), caddyfile.lastIndexOf('}'));
  expect(siteBlock).toContain('Strict-Transport-Security "max-age=31536000"');
  expect(siteBlock).not.toContain('includeSubDomains');
  expect(siteBlock).toContain('X-Content-Type-Options "nosniff"');
  expect(siteBlock).toContain('X-Frame-Options "DENY"');
  expect(siteBlock).toContain('Referrer-Policy "strict-origin-when-cross-origin"');
  expect(siteBlock).toContain('Permissions-Policy "camera=(), microphone=(), geolocation=()"');
  expect(siteBlock).toContain("Content-Security-Policy \"default-src 'self'");
  expect(siteBlock).toContain("frame-ancestors 'none'");
  expect(siteBlock).toContain("connect-src 'self' https://openrouter.ai;");
  // OR3's own policy wins, and this is the same one without a relay.
  expect(siteBlock).toContain('?Content-Security-Policy "' + appContentPolicy() + '"');
  expect(siteBlock).toContain('header_up X-OR3-Send-Content-Policy "1"');
});

test('Caddyfile keeps SSE streaming and compression intact', () => {
  const caddyfile = asset('Caddyfile');
  expect(caddyfile).toContain('encode zstd gzip');
  expect(caddyfile).toContain('reverse_proxy or3:3000');
  // Caddy detects text/event-stream responses and flushes them immediately.
  // Avoid a negative explicit interval: it prevents the upstream request from
  // being cancelled when a client disconnects mid-generation.
  expect(caddyfile).not.toContain('flush_interval -1');
});

test('local compose.yaml has no Caddy service', () => {
  const compose = asset('compose.yaml');
  expect(compose).not.toMatch(/^\s*caddy:/m);
});

test('compose.yaml bridges managed proxy trust into Nuxt runtime config', () => {
  const compose = asset('compose.yaml');
  expect(compose).toContain('NUXT_SECURITY_PROXY_TRUST_PROXY: "${OR3_TRUST_PROXY:-false}"');
});

test('dashboard updates isolate Docker access to the operator sidecar', () => {
  const compose = asset('compose.yaml');
  const operator = asset('compose.operator.yaml');
  expect(compose).not.toContain('operator-ipc');
  expect(compose).not.toContain('/var/run/docker.sock');
  expect(operator).toContain('target: /run/or3-operator');
  expect(operator).toContain('target: /var/run/docker.sock');
  expect(operator).toContain('source: ./dashboard-operator.mjs');
  expect(operator).toContain('target: /operator/dashboard-operator.mjs');
  expect(operator).toContain('group_add:');
  expect(operator).toContain('io.or3.cloud.deployment-id: ${OR3_DEPLOYMENT_ID}');
  expect(operator).toContain('cap_drop:');
  expect(operator).toContain('- ALL');
  expect(operator).toContain('host-root-equivalent');
  const cli = cloudCliSource();
  expect(cli).toContain('await chmod(ipc, 0o710);');
});

test('dashboard updates hand operator recreation to a separate helper container', async () => {
  const cli = cloudCliSource();
  const operator = readFileSync(DASHBOARD_OPERATOR, 'utf8');
  expect(cli).toContain("'run', '--detach', '--rm', '--network', 'none', '--read-only'");
  expect(cli).toContain("'--security-opt', 'no-new-privileges:true', '--cap-drop', 'ALL'");
  expect(cli).toContain("'--complete-handoff', jobId, project");
  expect(operator).toContain("process.argv[2] === '--complete-handoff'");
  expect(operator).toContain("['succeeded', 'failed', 'needs_attention'].includes(job.phase)");
  expect(operator).not.toContain("['rm', '--force', ...containerIds]");
  expect(operator).toContain("'up', '-d', '--no-deps', '--force-recreate', 'or3-operator'");
  expect(operator).toContain("'ps', '--status', 'running', '-q', 'or3-operator'");

  // The helper starts before the updater commits its job. Exercise the real
  // wait loop and disable Docker only at the terminal handoff boundary.
  await inDisposableDeployment(async (directory) => {
    const cloud = resolve(directory, '.or3-cloud');
    const job = { id: '123e4567-e89b-42d3-a456-426614174000', targetVersion: '1.2.3', startedAt: new Date().toISOString() };
    const jobPath = resolve(cloud, 'dashboard-update.json');
    await mkdir(cloud);
    await writeFile(resolve(directory, '.env'), 'OR3_DASHBOARD_UPDATES_ENABLED=false');
    await writeFile(resolve(cloud, 'state.json'), '{}');
    await writeFile(jobPath, JSON.stringify({ ...job, phase: 'running' }));
    const helper = Bun.spawn(['node', DASHBOARD_OPERATOR, '--complete-handoff', job.id, 'or3-test'], {
      cwd: directory, stderr: 'pipe', timeout: 3000,
    });
    try {
      await Bun.sleep(150);
      await writeFile(resolve(cloud, 'next.json'), JSON.stringify({ ...job, phase: 'succeeded' }));
      await rename(resolve(cloud, 'next.json'), jobPath);
      if (await helper.exited !== 0) throw new Error(await new Response(helper.stderr).text() || 'Handoff timed out');
    } finally {
      if (helper.exitCode === null) helper.kill();
      await helper.exited;
    }
  });
});

test('dashboard operator verifies exact release provenance before executing package code', () => {
  const operator = readFileSync(DASHBOARD_OPERATOR, 'utf8');
  expect(operator).toContain("NPM_CONFIG_IGNORE_SCRIPTS: 'true'");
  expect(operator).toContain("NPM_CONFIG_USERCONFIG: join(installDirectory, 'disabled-user.npmrc')");
  expect(operator).toContain("NPM_CONFIG_GLOBALCONFIG: join(installDirectory, 'disabled-global.npmrc')");
  expect(operator).not.toContain("NPM_CONFIG_USERCONFIG: '/dev/null'");
  expect(operator).not.toContain("NPM_CONFIG_GLOBALCONFIG: '/dev/null'");
  expect(operator).toContain("'audit',\n    'signatures'");
  expect(operator).toContain("expectedWorkflow = '.github/workflows/release-cloud.yml'");
  expect(operator).toContain("expectedRepository = 'https://github.com/Saluana/or3-chat'");
  expect(operator).toContain("statement?.predicate?.runDetails?.builder?.id !== 'https://github.com/actions/runner/github-hosted'");
  expect(operator).toContain("entries.length !== 2");
  expect(operator).toContain("manifest?.or3Cloud?.imageDigest");
  expect(operator).toContain("manifest?.or3Cloud?.sourceRevision !== expectedRelease.sourceRevision");
  expect(operator).toContain("OR3_EXPECTED_IMAGE_DIGEST: imageDigest");
  expect(operator).toContain('The managed updater did not complete successfully: ${processDiagnostic(updated)}');
  expect(operator).toContain('The exact dashboard updater could not recover the interrupted operation: ${processDiagnostic(recovered)}');
  expect(operator).toContain("maxAttestationBytes = 1024 * 1024");
  expect(operator).toContain("await verify(bundle");
  expect(operator).toContain("npmRequire('sigstore')");
  expect(operator).toContain("await trustedProvenance(expectedRelease) !== provenanceFingerprint");
  expect(operator).toContain("const auditPath = join(cloudDirectory, 'dashboard-update-audit.jsonl')");
  expect(operator).toContain("await audit('update_accepted'");
  expect(operator).toContain('void chmod(socketPath, 0o660)');
  expect(operator).toContain('async function completeOperatorHandoff(jobId, project)');
  expect(operator).toContain("'up', '-d', '--no-deps', '--force-recreate', 'or3-operator'");
  expect(operator).not.toContain("'exec',\n    '--yes'");
  expect(operator).not.toContain('shell: true');
});

test('dashboard operator rejects loose payloads and reconciles interrupted jobs', () => {
  const operator = readFileSync(DASHBOARD_OPERATOR, 'utf8');
  expect(operator).toContain("keys.length === 2");
  expect(operator).toContain("requestIdPattern.test(input.requestId)");
  expect(operator).toContain('void reconcileInterruptedJob()');
  expect(operator).toContain('await runRecovery(job);');
  expect(operator).toContain("job.phase = 'needs_attention'");
  expect(operator).toContain("if (updateClaimed)");
});

test('dashboard operator accepts only the exact start payload contract', () => {
  const valid = {
    requestId: '123e4567-e89b-42d3-a456-426614174000',
    targetVersion: '0.1.39',
  };
  expect(validStartInput(valid)).toBe(true);
  expect(validStartInput({ ...valid, command: 'docker system prune' })).toBe(false);
  expect(validStartInput({ ...valid, requestId: '../operator.sock' })).toBe(false);
  expect(validStartInput({ ...valid, targetVersion: '0.1.39 || true' })).toBe(false);
});

test('dashboard operator bounds mutation request rates', () => {
  const attempts: number[] = [];
  expect(consumeRateLimit(attempts, 1_000, 2, 1_000)).toBe(true);
  expect(consumeRateLimit(attempts, 1_100, 2, 1_000)).toBe(true);
  expect(consumeRateLimit(attempts, 1_200, 2, 1_000)).toBe(false);
  expect(consumeRateLimit(attempts, 2_001, 2, 1_000)).toBe(true);
});

test('dashboard update polling is bounded and announces state changes', () => {
  const card = readFileSync(DASHBOARD_UPDATE_CARD, 'utf8');
  expect(card).toContain('const ACTIVE_POLL_MS = 2000;');
  expect(card).toContain('const MAX_ACTIVE_POLL_MS = 15 * 60_000;');
  expect(card).toContain('const MAX_POLL_BACKOFF_MS = 30_000;');
  expect(card).toContain('role="status" aria-live="polite"');
  expect(card).toContain('role="alert" aria-live="assertive"');
  expect(card).not.toContain('setInterval');
});

test('dashboard operator persists only bounded release-check state', () => {
  const successful = {
    schemaVersion: 1,
    checkedAt: '2026-08-13T12:00:00.000Z',
    lastSuccessful: {
      checkedAt: '2026-08-13T12:00:00.000Z',
      latestVersion: '0.1.40',
      updateAvailable: true,
    },
  };
  expect(validReleaseCheck(successful)).toBe(true);
  expect(validReleaseCheck({ ...successful, injected: true })).toBe(false);
  expect(validReleaseCheck({ ...successful, failure: 'x'.repeat(4097) })).toBe(false);
});

test('dashboard operator accepts only bounded persisted job state', () => {
  const job = {
    id: '123e4567-e89b-42d3-a456-426614174000',
    targetVersion: '0.1.40',
    phase: 'failed',
    startedAt: '2026-08-13T12:00:00.000Z',
    completedAt: '2026-08-13T12:05:00.000Z',
    error: 'update failed',
  };
  expect(validDashboardUpdateJob(job)).toBe(true);
  expect(validDashboardUpdateJob({ ...job, injected: true })).toBe(false);
  expect(validDashboardUpdateJob({ ...job, error: 'x'.repeat(4097) })).toBe(false);
});

test('dashboard operator binds provenance to the OR3 tagged release workflow', () => {
  const version = '0.1.39';
  const digestBytes = Buffer.alloc(64, 7);
  const expectedRelease = {
    version,
    integrity: `sha512-${digestBytes.toString('base64')}`,
    sourceRevision: 'a'.repeat(40),
  };
  const statement = {
    _type: 'https://in-toto.io/Statement/v1',
    subject: [{
      name: `pkg:npm/%40or3/cloud@${version}`,
      digest: { sha512: digestBytes.toString('hex') },
    }],
    predicateType: 'https://slsa.dev/provenance/v1',
    predicate: {
      buildDefinition: {
        externalParameters: {
          workflow: {
            ref: `refs/tags/v${version}`,
            repository: 'https://github.com/Saluana/or3-chat',
            path: '.github/workflows/release-cloud.yml',
          },
        },
        resolvedDependencies: [{
          uri: `git+https://github.com/Saluana/or3-chat@refs/tags/v${version}`,
          digest: { gitCommit: 'a'.repeat(40) },
        }],
      },
      runDetails: { builder: { id: 'https://github.com/actions/runner/github-hosted' } },
    },
  };
  const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64');
  expect(provenanceStatement(encode(statement), expectedRelease)).toEqual(statement);
  const malicious = structuredClone(statement);
  malicious.predicate.buildDefinition.externalParameters.workflow.repository = 'https://github.com/attacker/or3-chat';
  expect(() => provenanceStatement(encode(malicious), expectedRelease)).toThrow('does not match the trusted release workflow');
  const wrongRevision = structuredClone(statement);
  wrongRevision.predicate.buildDefinition.resolvedDependencies[0].digest.gitCommit = 'b'.repeat(40);
  expect(() => provenanceStatement(encode(wrongRevision), expectedRelease)).toThrow('does not match the trusted release workflow');
});

test('Dockerfile builds shared Nuxt output only once on the native runner', () => {
  const dockerfile = readFileSync(DOCKERFILE, 'utf8');
  expect(dockerfile).toMatch(/^FROM --platform=\$BUILDPLATFORM node:.* AS dependency-manifests$/m);
  expect(dockerfile).toMatch(/^FROM --platform=\$BUILDPLATFORM node:.* AS operator-npm$/m);
  expect(dockerfile).toMatch(/^FROM --platform=\$BUILDPLATFORM node:.* AS build$/m);
  expect(dockerfile).toMatch(/^FROM busybox:1\.37\.0-uclibc@sha256:.* AS runtime-tools$/m);
  expect(dockerfile).toMatch(/^FROM gcr\.io\/distroless\/base-nossl-debian13:nonroot@sha256:[0-9a-f]{64} AS runtime$/m);
  expect(dockerfile).toMatch(/^FROM docker:27\.5\.1-cli@sha256:.* AS docker-client$/m);
  expect(dockerfile).toMatch(/^FROM node:24-bookworm-slim@sha256:.* AS dashboard-operator$/m);
  const toolsStage = dockerfile.slice(dockerfile.indexOf('FROM busybox:'), dockerfile.indexOf('FROM docker:'));
  expect(toolsStage).not.toContain('\nRUN ');
  expect(dockerfile).toContain('COPY --from=runtime-tools /bin/ /bin/');
  expect(dockerfile).toContain('COPY --from=docker-client /usr/local/bin/docker /usr/local/bin/docker');
  expect(dockerfile).toContain('COPY --from=docker-client /usr/local/libexec/docker/cli-plugins/docker-compose /usr/local/libexec/docker/cli-plugins/docker-compose');
  expect(dockerfile).toContain('COPY --from=docker-client /etc/ssl/certs/ca-certificates.crt /etc/ssl/certs/ca-certificates.crt');
  const appRuntime = dockerfile.slice(dockerfile.indexOf(' AS runtime\n'), dockerfile.length);
  expect(appRuntime).not.toContain('COPY --from=docker-client');
  expect(appRuntime).not.toContain('/usr/local/lib/node_modules/npm');
  expect(dockerfile).toContain('ENTRYPOINT ["/nodejs/bin/node"');
  expect(dockerfile).toContain('npm pkg set version=0.0.0-docker-dependencies');
  expect(dockerfile).toContain('COPY --from=dependency-manifests /app/package.json /app/package-lock.json ./');
  expect(dockerfile).toContain('COPY --from=operator-npm /usr/local/lib/node_modules/npm /usr/local/lib/node_modules/npm');
  expect(dockerfile).not.toContain('COPY package*.json bun.lock* ./');
});

test('Docker build context excludes generated CI and release evidence', () => {
  const ignored = readFileSync(DOCKERIGNORE, 'utf8').split(/\r?\n/);
  for (const path of ['output/', 'test-results/', 'playwright-report/', 'release-artifact/']) {
    expect(ignored).toContain(path);
  }
});

test('fixed-profile image declares the extension archive runtime', () => {
  const manifest = JSON.parse(readFileSync(ROOT_MANIFEST, 'utf8')) as {
    dependencies?: Record<string, string>;
  };
  expect(manifest.dependencies?.fflate).toBe('^0.8.4');
});

test('compose.yaml deep health treats degraded as unhealthy', () => {
  const compose = asset('compose.yaml');
  const healthcheck = compose.slice(compose.indexOf('healthcheck:'));
  expect(healthcheck).toContain('deep=true');
  expect(healthcheck).toContain('CMD-SHELL');
  expect(healthcheck).toContain('/nodejs/bin/node');
  expect(healthcheck).toContain('/usr/local/bin/node');
  expect(healthcheck).toContain("fs.openSync(p,'r+')");
  expect(healthcheck).toContain("b.status!=='ok'");
  expect(healthcheck).toContain('process.exit(1)');
  const vaultStart = healthcheck.indexOf('or3-vault:');
  const app = healthcheck.slice(0, vaultStart);
  expect(app).toContain('interval: 30s');
  expect(app).toContain('timeout: 5s');
  expect(app).toContain('retries: 4');
  expect(app).toContain('start_period: 30s');
  const vault = healthcheck.slice(vaultStart);
  expect(vault).toContain('interval: 30s');
  expect(vault).toContain('timeout: 5s');
  expect(vault).toContain('retries: 3');
  expect(vault).toContain('start_period: 20s');
  expect(compose).toContain('stop_grace_period: 25s');
});

test('container-side CLI probes support current and legacy explicit Node paths', () => {
  const cli = cloudCliSource();
  expect(cli).toContain("const CONTAINER_NODE = '/nodejs/bin/node';");
  expect(cli).toContain("const LEGACY_CONTAINER_NODE = '/usr/local/bin/node';");
  expect(cli).toContain("'sh', '-c', CONTAINER_NODE_SHELL, 'or3-node', script");
  expect(cli).not.toContain("'or3', 'node', '-e'");
  expect(cli).not.toContain("'or3', CONTAINER_NODE, '-e'");
});

test.each(['success', 'put', 'delete'] as const)('public verification orders canonical metadata and storage requests (%s)', async (failure) => {
  const base = new URL('https://fixture.invalid');
  const credentials = { email: 'fixture@example.test', password: 'fixture-only' };
  const historyIncarnation = 'fixture-history';
  const events: string[] = [];
  let bytes: ArrayBuffer;
  let hash: string;
  const transport = spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const request = new Request(input, init);
    const { origin, pathname } = new URL(request.url);
    expect(origin).toBe(base.origin);
    switch (pathname) {
      case '/': return new Response('fixture');
      case '/api/health': return Response.json({ status: 'ok', providers: { auth: { provider: 'basic-auth' }, sync: { provider: 'sqlite' }, storage: { provider: 'fs' } } });
      case '/api/basic-auth/sign-in': return Response.json({}, { headers: { 'set-cookie': 'fixture=session' } });
      case '/api/auth/session': return Response.json({ session: { user: { email: credentials.email }, workspace: { id: 'workspace' } } });
      case '/api/sync/pull': return Response.json({ changes: [], nextCursor: 0, historyIncarnation });
      case '/api/storage/presign-upload':
        hash = (await request.json()).hash;
        return Response.json({ storageId: 'storage', intentId: 'reservation', url: '/upload' });
      case '/upload':
        bytes = await request.arrayBuffer();
        return new Response();
      case '/api/sync/push': {
        const { ops } = await request.json();
        expect(ops).toHaveLength(1);
        const [{ operation, tableName, pk, payload }] = ops;
        expect({ tableName, pk }).toEqual({ tableName: 'file_meta', pk: hash });
        if (operation === 'put') expect(payload).toMatchObject({ hash, storage_id: 'storage', size_bytes: bytes.byteLength });
        else expect(payload).toEqual({ hash });
        events.push(operation);
        return Response.json({ historyIncarnation, results: [{ success: operation !== failure }] });
      }
      case '/download':
        events.push('download');
        return new Response(bytes);
      case '/api/storage/commit':
      case '/api/storage/presign-download':
      case '/api/storage/delete':
      case '/api/basic-auth/sign-out':
        events.push(pathname);
        return Response.json(pathname.endsWith('/presign-download') ? { url: '/download' } : {});
      default: throw new Error(`Unexpected fixture request ${pathname}`);
    }
  });
  try {
    const verification = verifyPublicApplication(base, credentials);
    if (failure === 'success') expect((await verification).status).toBe('ok');
    else await expect(verification).rejects.toThrow(`metadata ${failure === 'put' ? 'sync' : 'cleanup'} failed`);
    expect(events).toEqual([
      '/api/storage/commit', 'put',
      ...(failure === 'put' ? [] : ['/api/storage/presign-download', 'download']),
      'delete', ...(failure === 'delete' ? [] : ['/api/storage/delete']), '/api/basic-auth/sign-out',
    ]);
  } finally { transport.mockRestore(); }
});

test('updates rebuild legacy-owned data from the checksummed backup without recursive chown', () => {
  const cli = cloudCliSource();
  expect(cli).toContain('const MANAGED_RUNTIME_UID = 65532;');
  expect(cli).toContain("'--network', 'none', '--read-only', '--user', '0:0'");
  expect(cli).toContain("'--cap-drop', 'ALL', '--cap-add', 'CHOWN'");
  expect(cli).not.toContain('chown -R');
  const updateModule = cloudModule('commands/update.ts');
  const update = updateModule.slice(updateModule.indexOf('async function updateCommand'));
  expect(update).toContain('await setManagedVolumeRootOwnership(loaded.directory, state, oldEnv, targetImage, {');
  expect(update).toContain('await restoreVolumeArchive(loaded.directory, state.mode, nextEnv, backup.backupDir);');
  expect(update).toContain('await setManagedVolumeRootOwnership(loaded.directory, state, oldEnv, targetImage, previousRootOwnership);');
  expect(update.indexOf('await stopProject(loaded.directory, state.mode);')).toBeLessThan(update.indexOf('uid: MANAGED_RUNTIME_UID'));
});

test('credential reset keeps plaintext passwords out of Docker arguments', () => {
  const cli = cloudCliSource();
  expect(cli).toContain("'-e', 'OR3_RESET_OWNER_PASSWORD'");
  expect(cli).toContain("'-e', 'OR3_RESET_ADMIN_PASSWORD'");
  expect(cli).not.toContain('`OR3_RESET_OWNER_PASSWORD=${values.ownerPassword}`');
  expect(cli).not.toContain('`OR3_RESET_ADMIN_PASSWORD=${values.adminPassword}`');
});

test('lifecycle writes retain durability and streaming child ownership safeguards', async () => {
  const cli = cloudCliSource();
  const operator = readFileSync(DASHBOARD_OPERATOR, 'utf8');
  expect(cli).toContain('detached: process.platform');
  expect(cli).toContain("process.kill(-child.pid, 'SIGKILL')");
  expect(cli).toContain("await run('docker', ['info', '--format', '{{.Architecture}}'])");
  expect(cli).toContain('await durableRename(temporary, path)');
  expect(cli).toContain('await syncDirectory(dirname(destination))');
  expect(operator).toContain('await directory.sync()');

  await inDisposableDeployment(async (directory) => {
    const cloud = resolve(directory, '.or3-cloud');
    const jobPath = resolve(cloud, 'dashboard-update.json');
    const previous = resolve(directory, 'previous-job.json');
    const job = { id: '123e4567-e89b-42d3-a456-426614174000', targetVersion: '1.2.3', phase: 'running', startedAt: new Date().toISOString() };
    await mkdir(cloud);
    await writeFile(resolve(cloud, 'state.json'), JSON.stringify({ schemaVersion: 1, appVersion: job.targetVersion }));
    await writeFile(jobPath, JSON.stringify(job));
    await link(jobPath, previous);
    const child = Bun.spawn([process.execPath, DASHBOARD_OPERATOR], {
      cwd: directory, env: { OR3_DASHBOARD_OPERATOR_SOCKET: resolve(directory, 'operator.sock') },
      stdout: 'ignore', stderr: 'pipe',
    });
    try {
      // Startup reconciles the interrupted job. Existing readers retain the complete old record.
      const deadline = Date.now() + 3000;
      let current = JSON.parse(await readFile(jobPath, 'utf8'));
      while (current.phase === 'running' && child.exitCode === null && Date.now() < deadline) {
        await Bun.sleep(10);
        current = JSON.parse(await readFile(jobPath, 'utf8'));
      }
      if (child.exitCode !== null) throw new Error(await new Response(child.stderr).text());
      expect(current).toMatchObject({ ...job, phase: 'succeeded', completedAt: expect.any(String) });
      expect(JSON.parse(await readFile(previous, 'utf8'))).toEqual(job);
      expect((await stat(jobPath)).mode & 0o777).toBe(0o600);
    } finally {
      child.kill();
      await child.exited;
    }
  });
});

test('updates and recovery use journaled snapshots rather than resuming a partial target', () => {
  const cli = cloudCliSource();
  const backup = cloudModule('backup/create.ts');
  const captureAssets = backup.indexOf('await snapshotManagedAssets(directory, state.mode, backupDir)');
  expect(captureAssets).toBeGreaterThan(-1);
  expect(captureAssets).toBeLessThan(backup.indexOf('await startProject(directory, state.mode, env)'));
  expect(cli).toContain('await copyAssets(loaded.directory, state.mode);');
  expect(cli).toContain('async function restorePreMutationSnapshot(');
  expect(cli).toContain("phase: 'target-mutating'");
  expect(cli).toContain('previousBackupPath: previous.backupDir');
  expect(cli).toContain('await restoreManagedAssets(directory, backupPath, manifest);');
  expect(cli).toContain('await verifiedManagedAssetContents(backupPath, manifest);');
  expect(cli).toContain('targetVersion !== PACKAGE_VERSION');
  expect(cli).toContain('Interrupted update was rolled back to pre-update snapshot');
});

test('restore and adoption stream private archives into the managed volume', () => {
  const cli = cloudCliSource();
  expect(cli).toContain('pipeline(createReadStream(source), child.stdin)');
  expect(cli).toContain("'find /data -mindepth 1 -delete'");
  expect(cli).toContain("'tar xzf - -C /data'");
  expect(cli).toContain("'run', '--rm', '-i', '--network', 'none', '--read-only'");
  expect(cli).toContain("'-v', `${state.volumeName}:/data`");
  expect(cli).not.toContain("'run', '--rm', '-T', '--no-deps', '--user', '0:0', '--read-only'");
  expect(cli).not.toContain('`${backupPath}:/backup:ro`');
  expect(cli).not.toContain("'--user', '0:0', '-v', `${sourceVolume}:/source:ro`");
});

test('compose failures capture redacted state before cleanup', () => {
  const cli = cloudCliSource();
  expect(cli).toContain("['compose ps', ['ps', '-a']]");
  expect(cli).toContain("['compose logs', ['logs', '--tail=200']]");
  expect(cli).toContain("['inspect', '--format', '{{json .State}}', container]");
  expect(cli.match(/Captured Docker diagnostics:/g)?.length).toBe(2);
});

test('workflow setup preserves guarded checks, frozen installs and registry isolation', () => {
  const [checks, extended, candidate, release] = [DEVELOPMENT_WORKFLOW, EXTENDED_WORKFLOW, CANDIDATE_WORKFLOW, RELEASE_WORKFLOW]
    .map(path => parseWorkflow(readFileSync(path, 'utf8')));
  const { engines, packageManager } = JSON.parse(readFileSync(ROOT_MANIFEST, 'utf8'));
  const buildProfile = extended.jobs['performance-build'].env;
  expect(buildProfile).toEqual(extended.jobs['performance-browser'].env);
  expect(buildProfile).toMatchObject({
    OR3_AUTH_PROVIDER: 'basic-auth', OR3_SYNC_PROVIDER: 'sqlite', NUXT_PUBLIC_STORAGE_PROVIDER: 'fs',
    OR3_BASIC_AUTH_REFRESH_SECRET: expect.any(String),
  });
  const filters = Bun.YAML.parse(checks.jobs.changes.steps.find(step => step.id === 'changes')!.with!.filters!) as Record<string, string[]>;
  for (const lane of ['agent_link', 'browser', 'recovery', 'cloud']) {
    expect(filters[lane]).toContain('.github/actions/**');
  }
  expect(checks.jobs.agents.steps.some(step => step.run ===
    'node --experimental-strip-types --test packages/agent-link/test/*.test.ts packages/agent-link/iroh-web/test/*.test.mjs desktop/test/control.test.mjs')).toBe(true);
  expect(checks.jobs.agents.steps.some(step => step.run ===
    'node --experimental-test-module-mocks --test packages/agent-link/iroh-web/test/host-route.mjs')).toBe(true);
  const lane = "env.RUN_LANE == 'true'";
  const guarded = ['core-lint-typecheck', 'core-tests', 'browser-e2e', 'browser-recovery'];
  expect(checks.jobs['core-lint-typecheck'].steps.find(step => step.run === 'bun run check:test-projects')?.if).toBe(lane);
  expect(checks.jobs['browser-e2e'].steps.find(step => step.run === 'bun run test:e2e:home-widget-containment')?.if)
    .toBe(lane + " && matrix.suite == 'chat-tools'");
  const cache = checks.jobs['core-lint-typecheck'].steps.find(step => step.id === 'bun_cache')!;
  expect(cache.with).toEqual({
    path: '~/.bun/install/cache',
    key: "bun-clean-v2-${{ runner.os }}-${{ runner.arch }}-${{ hashFiles('bun.lock', 'packages/hosted-billing/bun.lock') }}",
    'restore-keys': 'bun-clean-v2-${{ runner.os }}-${{ runner.arch }}-',
  });
  for (const [workflow, names] of [
    [checks, [...guarded, 'agents', 'contracts']],
    [extended, ['full-unit-tests', 'browser-recovery-sync', 'browser-storage-auth', 'hosted-billing', 'browser-s3',
      'lint', 'performance-browser', 'performance-build', 'plugin-runtime', 'plugin-runtime-builds', 'fixed-cloud-image']],
    [candidate, ['source-validation', 'chat-tools', 'package']],
    [release, []],
  ] as const) {
    const { jobs } = workflow;
    const callers = Object.keys(jobs).filter(name => jobs[name].steps.some(step => step.uses?.startsWith('./')));
    expect(callers.sort()).toEqual(names.filter(name => name !== 'core-lint-typecheck').sort());
    for (const name of names) {
      const permissions = jobs[name].permissions ?? workflow.permissions ?? {};
      expect(Object.values(permissions).every(value => value === 'read')).toBe(true);
      const steps = expandSetup(jobs[name].steps);
      const guard = workflow === checks && guarded.includes(name) ? lane : undefined;
      expect(steps[0].uses).toBe('actions/checkout@v7');
      expect(steps[0].if).toBe(guard);
      expect(Object.keys(steps[0].with ?? {}).filter(key => key !== 'fetch-depth')).toEqual([]);
      const [, node, bun, restore] = steps;
      expect([node.uses, bun.uses, restore.uses]).toEqual(['actions/setup-node@v7', 'oven-sh/setup-bun@v2', 'actions/cache/restore@v6']);
      const registry = workflow === candidate && name !== 'chat-tools';
      expect(node.with).toEqual({
        'node-version': engines.node.slice(1),
        ...(registry ? { 'registry-url': 'https://registry.npmjs.org' } : {}),
        ...(registry || name === 'fixed-cloud-image' ? { 'package-manager-cache': false } : {}),
      });
      expect('bun@' + bun.with?.['bun-version']).toBe(packageManager);
      expect(restore.with).toEqual(cache.with);
      const command = name === 'core-lint-typecheck' ? 'bun install --frozen-lockfile --backend=copyfile' : 'bun install --frozen-lockfile';
      const install = steps.find(step => step.run === command)!;
      expect(steps.indexOf(install)).toBeGreaterThan(steps.indexOf(restore));
      for (const step of [node, bun, restore, install]) {
        expect(step.if).toBe(guard);
      }
      const saves = steps.filter(step => step.uses === 'actions/cache/save@v6');
      const writer = name === 'core-lint-typecheck' || name === 'browser-e2e';
      expect(saves).toHaveLength(writer ? 1 : 0);
      if (writer) {
        const browser = name === 'browser-e2e';
        const id = browser ? 'chromium_cache' : 'bun_cache';
        const suite = browser ? " && matrix.suite == 'chat-tools'" : '';
        expect(saves[0].if).toBe(`${lane} && github.event_name == 'push'${suite} && steps.${id}.outputs.cache-hit != 'true'`);
        expect(saves[0].with).toEqual({
          path: steps.find(step => step.id === id)?.with?.path,
          key: '${{ steps.' + id + '.outputs.cache-primary-key }}',
        });
      }
    }
  }
  for (const name of ['marketplace-cli', 'or3-marketplace-check', 'or3-marketplace', 'publish-openclaw']) {
    const path = resolve(import.meta.dir, '../../../.github/workflows', name + '.yml');
    const { jobs } = parseWorkflow(readFileSync(path, 'utf8'));
    // The Marketplace draft calls a reusable workflow at job level, with no local steps.
    for (const job of Object.values(jobs)) expect(job.steps?.some(step => step.uses?.startsWith('./')) ?? false).toBe(false);
  }
  for (const job of [candidate.jobs.identity, candidate.jobs['image-contracts'], candidate.jobs.lifecycle,
    release.jobs.promote, release.jobs['publish-npm'], release.jobs['dashboard-lifecycle']]) {
    const node = job.steps.find(step => step.uses === 'actions/setup-node@v7');
    expect(node?.with).toEqual({
      'node-version': engines.node.slice(1), 'registry-url': 'https://registry.npmjs.org', 'package-manager-cache': false,
    });
  }
  expect(release.jobs['publish-npm'].steps.some(step => step.uses?.startsWith('actions/checkout@'))).toBe(false);
});

test('browser setup restores the matching shell and keeps library checks on qualification jobs', () => {
  const checks = parseWorkflow(readFileSync(DEVELOPMENT_WORKFLOW, 'utf8')).jobs;
  const extended = parseWorkflow(readFileSync(EXTENDED_WORKFLOW, 'utf8')).jobs;
  const candidate = parseWorkflow(readFileSync(CANDIDATE_WORKFLOW, 'utf8')).jobs;
  for (const job of [checks['browser-e2e'], checks['browser-recovery'], candidate['chat-tools'],
    extended['browser-recovery-sync'], extended['browser-storage-auth'], extended['hosted-billing'],
    extended['browser-s3'], extended['performance-browser']]) {
    const guarded = job === checks['browser-e2e'] || job === checks['browser-recovery'];
    const steps = expandSetup(job.steps);
    const index = steps.findIndex(step => step.id === 'playwright_version');
    const dependencies = steps.findIndex(step => step.run === 'bun install --frozen-lockfile');
    expect(dependencies).toBeGreaterThan(0);
    expect(index).toBeGreaterThan(dependencies);
    const [version, cache, install, libraries] = steps.slice(index);
    expect(version.run).toContain('@playwright/test/package.json');
    expect(version.if).toBe(guarded ? "env.RUN_LANE == 'true'" : undefined);
    expect(cache.if).toBe(version.if);
    expect(cache.uses).toBe('actions/cache/restore@v6');
    expect(cache.id).toBe('chromium_cache');
    expect(cache.with).toEqual({
      path: '~/.cache/ms-playwright',
      key: 'playwright-chromium-shell-${{ runner.os }}-${{ runner.arch }}-${{ steps.playwright_version.outputs.version }}',
    });
    expect(install.run).toBe('bunx playwright install --only-shell chromium');
    expect(install.if).toBe((guarded ? "env.RUN_LANE == 'true' && " : '') + "steps.chromium_cache.outputs.cache-hit != 'true'");
    if (guarded) {
      expect(steps.some(step => step.run?.includes('playwright install-deps'))).toBe(false);
    } else {
      expect(libraries.if).toBeUndefined();
      expect(libraries.run).toContain(`if ldd "$browser" | grep '=> not found'; then`);
      expect(libraries.run).toContain('bunx playwright install-deps chromium');
    }
  }
});

test('candidate verification reuses the exact built digest without rebuilding', () => {
  const workflow = readFileSync(CANDIDATE_WORKFLOW, 'utf8');
  const verifier = readFileSync(resolve(import.meta.dir, '../../../scripts/release/verify-image-contract.mjs'), 'utf8');
  expect(workflow).toContain('scripts/release/verify-image-contract.mjs "$IMAGE@$IMAGE_DIGEST"');
  expect(verifier).toContain('/usr/local/bin/docker manifest inspect "$1"');
  expect(workflow).toContain('OR3_CLOUD_TEST_IMAGE="$CANDIDATE_IMAGE"');
  expect(workflow.match(/docker\/build-push-action@v6/g)?.length).toBe(2);
  expect(workflow).toContain('digest: ${{ steps.build-app.outputs.digest }}');
  expect(workflow).toContain('needs: [identity, source-validation, chat-tools, build-app, build-operator, package, image-contracts, security-scan, arm-runtime, lifecycle]');
  expect(workflow).toContain('cache-from: type=registry,ref=ghcr.io/saluana/or3-chat:buildcache-cloud');
  expect(workflow).toContain('cache-to: type=registry,ref=ghcr.io/saluana/or3-chat:buildcache-cloud,mode=max');
  expect(verifier).toContain('test "$(/usr/local/bin/node /usr/local/lib/node_modules/npm/bin/npm-cli.js --version)" = 11.6.2');
});

test('OpenClaw qualification and tag publication use separate authority', () => {
  const workflow = parseWorkflow(readFileSync(resolve(import.meta.dir, '../../../.github/workflows/publish-openclaw.yml'), 'utf8'));
  const { qualify, publish } = workflow.jobs;
  expect((qualify.permissions ?? workflow.permissions)['id-token']).not.toBe('write');
  expect(publish?.permissions?.['id-token']).toBe('write');
  expect(publish.needs).toBe('qualify');
  expect(publish.if).toBe("github.event_name == 'push' && startsWith(github.ref, 'refs/tags/openclaw-v')");
  const uploaded = qualify.steps.find(step => step.uses?.startsWith('actions/upload-artifact@'));
  const downloaded = publish.steps.find(step => step.uses?.startsWith('actions/download-artifact@'));
  expect(downloaded?.with?.name).toBe(uploaded?.with?.name);
  expect(uploaded?.with?.name).toBeTruthy();
  expect(publish.steps.some(step => step.uses?.startsWith('actions/checkout@'))).toBe(false);
});

test('development image is built once, smoked by digest, and only then tagged', async () => {
  const workflow = readFileSync(DEVELOPMENT_WORKFLOW, 'utf8');
  const image = workflow.slice(workflow.indexOf('  dev-image:'), workflow.indexOf('  dev-smoke:'));
  const smoke = workflow.slice(workflow.indexOf('  dev-smoke:'), workflow.indexOf('  dev-publish:'));
  const publish = workflow.slice(workflow.indexOf('  dev-publish:'));
  expect(image.match(/docker\/build-push-action@v6/g)?.length).toBe(1);
  expect(image).toContain('needs: core');
  expect(image).toContain('buildcache-dev');
  expect(image).toContain('docker manifest inspect "$IMAGE"');
  expect(image).toContain('refusing to reuse or overwrite it');
  expect(image).toContain('platforms: ${{ steps.identity.outputs.platform }}');
  // Architectures must never share an immutable identity, and reuse must
  // distinguish a confirmed missing manifest from a registry failure.
  expect(image).toContain('image=ghcr.io/saluana/or3-chat:dev-$short-$arch');
  expect(image).toContain('Could not confirm whether $IMAGE exists');
  expect(image).toContain("grep -Eqi 'manifest unknown|name unknown|no such manifest|not found'");
  expect(image).toContain('docker pull --platform "$PLATFORM" "$IMAGE"');
  expect(image).toContain("actual_platform=\"$(docker image inspect --format '{{.Os}}/{{.Architecture}}' \"$IMAGE\")\"");
  expect(smoke).toContain('/api/health?deep=true');
  expect(smoke).toContain("docker inspect --format '{{.State.Running}}'");
  expect(smoke).toContain('smoke-create-docker.mjs');
  expect(smoke).toContain('--read-only');
  expect(smoke).toContain('--cap-drop ALL');
  expect(smoke).toContain('docker pull --platform "$PLATFORM" "$REF"');
  expect(smoke).toContain('--platform "$PLATFORM"');
  expect(smoke).toContain('docker rm -f or3-dev-smoke');
  expect(smoke).toContain('docker volume rm or3-dev-smoke-data');
  // dev-publish reads dev-image outputs, so dev-image must be a direct need.
  expect(publish).toContain('needs: [dev-image, dev-smoke]');
  const jobs = parseWorkflow(workflow).jobs;
  expect(jobs['dev-publish'].if).toBe("needs.dev-image.outputs.advance_dev == 'true'");
  const stepOutput = /^\$\{\{ steps\.([\w-]+)\.outputs\.([\w-]+) \}\}$/;
  const channel = jobs['dev-image'].outputs?.advance_dev?.match(stepOutput);
  expect(channel).toBeTruthy();
  const selectChannel = jobs['dev-image'].steps.find(step => step.id === channel![1])?.run;
  expect(selectChannel).toBeTruthy();
  const build = jobs['dev-image'].steps.find(step => step.uses?.startsWith('docker/build-push-action@'));
  const cache = build?.with?.['cache-to']?.match(stepOutput);
  expect(cache?.[1]).toBe(channel![1]);
  const sharedCache = 'type=registry,ref=ghcr.io/saluana/or3-chat:buildcache-dev';
  expect(build?.with?.['cache-from']).toBe(sharedCache);
  await inDisposableDeployment(async directory => {
    const output = resolve(directory, 'channel');
    for (const ref of ['refs/heads/or3-cloud', 'refs/heads/OR3-Cloud', 'refs/tags/or3-cloud', 'refs/heads/feature']) {
      await writeFile(output, '');
      const result = spawnSync('bash', ['-eu', '-c', selectChannel!], { env: { GITHUB_REF: ref, GITHUB_OUTPUT: output } });
      expect(result.status).toBe(0);
      const values = (await readFile(output, 'utf8')).split('\n');
      expect(values.includes(`${channel![2]}=true`)).toBe(ref === 'refs/heads/or3-cloud');
      expect(values.includes(`${cache![2]}=${sharedCache},mode=max`)).toBe(ref === 'refs/heads/or3-cloud');
    }
  });
  expect(publish).toContain('tag="ghcr.io/saluana/or3-chat:dev-${ARCH}"');
  expect(publish).toContain('imagetools create -t "$tag" "$REF"');
  expect(publish).toContain('test "$published" = "$EXPECTED_DIGEST"');
  expect(workflow).not.toContain('npm publish');
  expect(workflow).not.toContain('contents: write');
  expect(workflow).not.toContain('release:prepare');
  expect(workflow).toContain("- 'plugins/**'");
  expect(workflow).toContain("github.ref == 'refs/heads/or3-cloud'");
});

test('development compose deployment is separate from managed installers', () => {
  const compose = readFileSync(DEV_COMPOSE, 'utf8');
  expect(compose).toContain('image: ${OR3_IMAGE:?');
  expect(compose).toContain('name: or3-dev');
  expect(compose).toContain('or3-dev-data:/data');
  expect(compose).toContain('deep=true');
  const effective = compose
    .split(/\r?\n/)
    .filter((line) => !line.trimStart().startsWith('#'))
    .join('\n');
  expect(effective).not.toMatch(/^\s*or3-operator:/m);
  expect(effective).not.toContain('dashboard-operator');
  expect(effective).not.toContain('@or3/cloud');
});

test('clean browser smoke uses the explicit super-admin elevation route', async () => {
  const smoke = readFileSync(BROWSER_SMOKE, 'utf8');
  expect(smoke).toContain("page.goto(`${baseUrl}/admin/login`, { waitUntil: 'domcontentloaded' })");
  await inDisposableDeployment(async (directory) => {
    await writeFile(resolve(directory, '.env'), 'OR3_MANAGED_OWNER_EMAIL=owner@example.test\nOR3_ADMIN_USERNAME=separate-admin\nOR3_ADMIN_PASSWORD=wrong-source');
    await writeFile(resolve(directory, '.or3-initial-credentials'), 'OR3_BASIC_AUTH_BOOTSTRAP_PASSWORD=fixture-owner\nOR3_ADMIN_PASSWORD=fixture-admin');
    const helper = pathToFileURL(resolve(import.meta.dir, '../../../scripts/release/smoke-deployment.mjs')).href;
    const readCredentials = `import { deploymentCredentials } from ${JSON.stringify(helper)}; console.log(JSON.stringify(await deploymentCredentials()));`;
    const result = spawnSync(process.execPath, ['-e', readCredentials], { cwd: directory, encoding: 'utf8' });
    expect(result.status, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual({
      ownerEmail: 'owner@example.test', ownerPassword: 'fixture-owner',
      adminUsername: 'separate-admin', adminPassword: 'fixture-admin',
    });
  });
  expect(smoke).not.toContain("page.goto(`${baseUrl}/admin`, { waitUntil: 'commit' })");
});

test('clean browser smoke proves owner session hydration before leaving sign-in', () => {
  const smoke = readFileSync(BROWSER_SMOKE, 'utf8');
  const signIn = smoke.slice(
    smoke.indexOf('async function signInOwner'),
    smoke.indexOf('async function verifyAdminAccess'),
  );
  const submit = signIn.indexOf("dialog.locator('button[type=\"submit\"]').click()");
  const session = signIn.indexOf('waitForOwnerSession(page, email)');
  const shell = signIn.indexOf("page.locator('[data-chat-input]')");
  expect(submit).toBeGreaterThan(-1);
  expect(session).toBeGreaterThan(submit);
  expect(shell).toBeGreaterThan(session);
});

test('release digest verification uses buildx-compatible manifest output', () => {
  const workflow = readFileSync(RELEASE_WORKFLOW, 'utf8');
  const { promote, 'candidate-source': source } = parseWorkflow(workflow).jobs;
  expect(promote.needs).toBe('candidate-source');
  expect(source?.permissions?.actions).toBe('read');
  expect(source?.permissions?.packages).not.toBe('write');
  const candidate = promote.steps.find(step => step.uses?.startsWith('actions/download-artifact@') && step.with?.['run-id']);
  expect(candidate?.with?.['github-token']).toBeTruthy();
  expect(candidate?.with?.['run-id']).toContain('needs.');
  expect(workflow).not.toContain('.Index.Digest');
  expect(workflow).toContain('candidate-receipt.mjs verify');
  expect(workflow).toContain('imagetools create --tag "$RELEASE_IMAGE" "$candidate_image@$candidate_digest"');
  expect(workflow).not.toContain('docker/build-push-action');
  expect(workflow).toContain('dashboard-lifecycle:');
  expect(workflow).toContain('smoke-dashboard-update.mjs');
  const rollback = workflow.slice(
    workflow.indexOf('      - name: Roll back and verify previous release'),
    workflow.indexOf('      - name: Capture post-publication lifecycle diagnostics'),
  );
  expect(rollback).toContain('npx --yes "@or3/cloud@$VERSION" rollback --yes');
  expect(rollback).toContain('npx --yes "@or3/cloud@$VERSION" verify');
  expect(rollback).not.toContain('npx --yes "@or3/cloud@$PREVIOUS_VERSION" verify');
  expect(rollback).toContain('grep -q "^OR3_VERSION=\'$PREVIOUS_VERSION\'$" "$MANAGED/.env"');
  expect(workflow).toContain('No earlier dashboard-compatible release satisfies minimum source');
});

test('stable image promotion writes only confirmed missing tags and resumes matching tags', async () => {
  const root = resolve(import.meta.dir, '../../..');
  const steps = parseWorkflow(readFileSync(RELEASE_WORKFLOW, 'utf8')).jobs.promote.steps;
  const check = steps.find(step => step.id === 'stable-tags')?.run;
  const promote = steps.find(step => step.id === 'promote')!.run!;
  const registry = 'ghcr.io/saluana/or3-chat';
  const digest = (body: string) => 'sha256:' + createHash('sha256').update(body).digest('hex');
  await inDisposableDeployment(async directory => {
    const artifact = resolve(directory, 'release-artifact');
    await mkdir(artifact);
    await symlink(resolve(root, 'scripts'), resolve(directory, 'scripts'), 'dir');
    await writeFile(resolve(artifact, 'candidate-receipt.json'), JSON.stringify({
      version: '1.2.3', candidateImage: registry + ':candidate-app', candidateDigest: digest('app'),
      operatorCandidateImage: registry + ':candidate-operator', operatorCandidateDigest: digest('operator'),
    }));
    const transport = resolve(directory, 'registry.mjs');
    await writeFile(transport, [
      'globalThis.fetch = async (url, init) => {',
      '  const { origin, pathname } = new URL(url);',
      '  if (origin !== "https://ghcr.io") throw new Error("Unexpected registry");',
      '  const auth = new Headers(init?.headers).get("authorization");',
      '  if (pathname === "/token" && auth === "Basic " + Buffer.from("test:fixture").toString("base64")) return Response.json({token:"registry-fixture"});',
      '  if (auth !== "Bearer registry-fixture") throw new Error("Missing registry authorization");',
      '  const kind = pathname.endsWith("/1.2.3-operator") ? "operator" : "app";',
      '  if (pathname !== "/v2/saluana/or3-chat/manifests/1.2.3" + (kind === "operator" ? "-operator" : "")) throw new Error("Unexpected tag");',
      '  const state = process.env[kind.toUpperCase()];',
      '  if (state === "transport") throw new Error("Connection failed");',
      '  if (state === "same" || state === "conflict") return new Response(state === "same" ? kind : "other");',
      '  if (state === "invalid404") return new Response("manifest unknown", {status:404});',
      '  const status = state === "denied" ? 403 : state === "server" ? 503 : 404;',
      '  const codes = {missing:["MANIFEST_UNKNOWN"], mixed:["MANIFEST_UNKNOWN","DENIED"], unknownRepo:["NAME_UNKNOWN"]}[state] ?? ["DENIED"];',
      '  return Response.json({errors:codes.map(code => ({code}))}, {status});',
      '};',
    ].join('\n'));
    // The older manifest CLI can flatten authorization errors into "no such manifest".
    // Record registry writes separately from the transport used to inspect either tag.
    const docker = [
      'docker() {',
      '  case "$1 $2 $3" in',
      '    "manifest inspect "*) if [ "$3" = "$RELEASE_IMAGE" ]; then state="$APP"; else state="$OPERATOR"; fi',
      '      case "$state" in same|conflict) return 0;; *) echo "no such manifest: $3" >&2; return 1;; esac;;',
      '    "buildx imagetools create") echo "$5 $6" >> "$TRACE";;',
      '    "buildx imagetools inspect") if [ "$4" = "$RELEASE_IMAGE" ]; then echo "Digest: $APP_DIGEST"; else echo "Digest: $OPERATOR_DIGEST"; fi;;',
      '    *) return 2;;',
      '  esac',
      '}',
    ].join('\n');
    const output = resolve(directory, 'output');
    const trace = resolve(directory, 'writes');
    const appWrite = registry + ':1.2.3 ' + registry + ':candidate-app@' + digest('app');
    const operatorWrite = registry + ':1.2.3-operator ' + registry + ':candidate-operator@' + digest('operator');
    for (const [app, operator, writes] of [
      ['same', 'same', []], ['missing', 'missing', [appWrite, operatorWrite]],
      ['missing', 'same', [appWrite]], ['same', 'missing', [operatorWrite]],
      ['denied', 'same', null], ['missing', 'transport', null], ['server', 'same', null],
      ['same', 'invalid404', null], ['mixed', 'same', null], ['same', 'unknownRepo', null],
      ['conflict', 'missing', null], ['missing', 'conflict', null],
    ] as const) {
      await writeFile(output, '');
      await writeFile(trace, '');
      const env = {
        ...process.env,
        GITHUB_ACTOR: 'test', GH_TOKEN: 'fixture', GITHUB_OUTPUT: output,
        TRACE: trace, NODE_OPTIONS: '--import=' + transport,
        APP: app, OPERATOR: operator,
        RELEASE_IMAGE: registry + ':1.2.3',
        OPERATOR_RELEASE_IMAGE: registry + ':1.2.3-operator',
        APP_DIGEST: digest(app === 'conflict' ? 'other' : 'app'),
        OPERATOR_DIGEST: digest(operator === 'conflict' ? 'other' : 'operator'),
      };
      const run = (script: string, extra: Record<string, string | undefined> = {}) =>
        spawnSync('bash', ['-eu', '-c', docker + '\n' + script], {
          cwd: directory, env: { ...env, ...extra }, encoding: 'utf8',
        });
      const inspection = check ? run(check) : undefined;
      const state = Object.fromEntries((await readFile(output, 'utf8')).trim().split('\n').map(line => line.split('=')));
      const result = inspection && inspection.status !== 0 ? inspection : run(promote, {
        APP_EXISTS: state.app_exists,
        OPERATOR_EXISTS: state.operator_exists,
      });
      expect(result.status === 0, app + '/' + operator + ': ' + result.stderr).toBe(writes !== null);
      expect((await readFile(trace, 'utf8')).trim().split('\n').filter(Boolean)).toEqual(writes ?? []);
    }
  });
});

test('npm publication identifies the qualified tarball as a local file', () => {
  const workflow = readFileSync(RELEASE_WORKFLOW, 'utf8');
  const publishJob = workflow.slice(
    workflow.indexOf('  publish-npm:'),
    workflow.indexOf('  dashboard-lifecycle:'),
  );
  expect(workflow).toContain(
    'npm publish "./release-artifact/or3-cloud-$VERSION.tgz" --access public',
  );
  expect(workflow).toContain('already published with the qualified immutable tarball; continuing verification.');
  expect(publishJob).toContain('packages: read');
  expect(publishJob.indexOf('docker/login-action@v3')).toBeLessThan(
    publishJob.indexOf('Re-verify promoted image and exact package'),
  );
  expect(publishJob).toContain('for attempt in $(seq 1 60)');
  expect(publishJob).toContain('actual="$(resolve_digest "ghcr.io/saluana/or3-chat:$VERSION")"');
  expect(publishJob).toContain('actual_operator="$(resolve_digest "ghcr.io/saluana/or3-chat:$VERSION-operator")"');
  expect(publishJob).not.toMatch(/imagetools inspect .*\| awk/);
});

test('candidate evidence is source-qualified and cannot publish a release', () => {
  const candidate = readFileSync(CANDIDATE_WORKFLOW, 'utf8');
  const lifecycle = candidate.slice(candidate.indexOf('  lifecycle:'), candidate.indexOf('  receipt:'));
  expect(candidate).toContain('candidate-$VERSION-$source_sha');
  expect(candidate).toContain('candidate-operator-$VERSION-$source_sha');
  expect(candidate).toContain('candidate-evidence-$VERSION-$source_sha');
  expect(candidate).toContain('source_sha="$(git rev-parse HEAD)"');
  expect(candidate).toContain('bun run release:prepare -- --version "$VERSION" --registry');
  expect(candidate).not.toContain('bun run release:prepare -- --version "$VERSION" --registry --full');
  expect(candidate.indexOf('assert_image_missing "$candidate"')).toBeLessThan(candidate.indexOf('bun install --frozen-lockfile'));
  expect(candidate).toContain('or3 verify');
  expect(candidate).not.toContain('npm publish');
  expect(candidate).not.toContain('contents: write');
  expect(lifecycle).toContain('ref: ${{ needs.identity.outputs.source_sha }}');
  expect(lifecycle).toContain('path: ${{ runner.temp }}/or3-browser-qualification.json');
});

test('lifecycle identity evidence follows the required recovery sequence', () => {
  const workflow = readFileSync(CANDIDATE_WORKFLOW, 'utf8');
  const lifecycle = workflow.slice(workflow.indexOf('  lifecycle:'), workflow.indexOf('  receipt:'));
  const begin = lifecycle.indexOf('bash "$RUNNER_TEMP/or3-lifecycle-evidence" begin');
  const init = lifecycle.indexOf('init "$MANAGED"');
  const baseline = lifecycle.indexOf('bash "$RUNNER_TEMP/or3-lifecycle-evidence" baseline');
  const validation = lifecycle.indexOf('validation-failure "$CANDIDATE_TARBALL"');
  const restore = lifecycle.indexOf('or3 recover --restore --yes');
  const rollback = lifecycle.indexOf('or3 rollback --yes');
  const checks = [...lifecycle.matchAll(/bash "\$RUNNER_TEMP\/or3-lifecycle-evidence" assert-baseline/g)].map((m) => m.index!);
  const finish = lifecycle.indexOf('bash "$RUNNER_TEMP/or3-lifecycle-evidence" finish');
  expect(begin).toBeGreaterThan(-1); expect(init).toBeGreaterThan(begin); expect(baseline).toBeGreaterThan(init);
  expect(checks).toHaveLength(3); expect(validation).toBeGreaterThan(baseline);
  expect(checks[0]).toBeGreaterThan(validation); expect(checks[0]).toBeLessThan(restore);
  expect(checks[1]).toBeGreaterThan(restore); expect(checks[1]).toBeLessThan(rollback);
  expect(checks[2]).toBeGreaterThan(rollback); expect(finish).toBeGreaterThan(checks[2]);
  expect(lifecycle.indexOf('or3 recover --finish', checks[2])).toBeLessThan(finish);
  expect(lifecycle).toContain('${{ runner.temp }}/or3-lifecycle-qualification.json');
});

test('candidate workflow retains source-bound image and scan qualifications', () => {
  const workflow = readFileSync(CANDIDATE_WORKFLOW, 'utf8');
  const image = workflow.slice(workflow.indexOf('  image-contracts:'), workflow.indexOf('  security-scan:'));
  const scan = workflow.slice(workflow.indexOf('  security-scan:'), workflow.indexOf('  arm-runtime:'));
  const arm = workflow.slice(workflow.indexOf('  arm-runtime:'), workflow.indexOf('  lifecycle:'));
  expect(image).toContain('path: ${{ runner.temp }}/or3-image-qualification.json');
  expect(arm).toContain('path: ${{ runner.temp }}/or3-arm-qualification.json');
  expect(scan).toContain('ref: ${{ needs.identity.outputs.source_sha }}');
  expect(scan).toContain('--qualification-out scanAmd64.json');
  expect(scan).toContain('--qualification-out scanArm64.json');
  expect(scan).toContain('if-no-files-found: error');
  const receipt = workflow.slice(workflow.indexOf('  receipt:'));
  const evidence = parseWorkflow(workflow).jobs.receipt.steps.filter(step => step.run?.includes('candidate-receipt.mjs verify-basic-evidence'));
  expect(evidence).toHaveLength(2);
  for (const step of evidence) {
    expect(step.env).toEqual({
      CANDIDATE_IMAGE: '${{ needs.identity.outputs.image }}',
      CANDIDATE_OPERATOR_IMAGE: '${{ needs.identity.outputs.operator }}',
      CANDIDATE_DIGEST: '${{ needs.build-app.outputs.digest }}',
      OPERATOR_DIGEST: '${{ needs.build-operator.outputs.digest }}',
      CANDIDATE_TARBALL: 'release-artifact/or3-cloud-${{ needs.identity.outputs.version }}.tgz',
    });
  }
  expect(receipt).toContain('candidate-receipt.mjs verify-basic-evidence');
  expect(receipt.indexOf('candidate-receipt.mjs verify-basic-evidence')).toBeLessThan(receipt.indexOf('candidate-receipt.mjs create'));
  expect(receipt.lastIndexOf('candidate-receipt.mjs verify-basic-evidence')).toBeGreaterThan(receipt.indexOf('Publish receipt and exact tarball as candidate evidence'));
  expect(receipt).toContain('--receipt release-artifact/candidate-receipt.json');
  expect(receipt).toContain('release-artifact/basic-qualification');
});

test('authenticated cloud package binds updates to the qualified image digest', () => {
  const candidate = readFileSync(CANDIDATE_WORKFLOW, 'utf8');
  const cli = cloudCliSource();
  expect(candidate).toContain('npm pkg set "or3Cloud.imageDigest=$IMAGE_DIGEST"');
  expect(candidate).toContain('npm pkg set "or3Cloud.operatorImageDigest=$OPERATOR_IMAGE_DIGEST"');
  expect(candidate).toContain('npm pkg set "or3Cloud.sourceRevision=$SOURCE_REVISION"');
  expect(candidate.indexOf('docker/build-push-action@v6')).toBeLessThan(candidate.indexOf('npm pkg set "or3Cloud.imageDigest=$IMAGE_DIGEST"'));
  expect(cli).toContain('pullImage(targetImageTag, expectedImageDigest(targetVersion))');
  expect(cli).toContain('revision.toLowerCase() !== expectedRevision');
  expect(cli).toContain('const targetImage = imageAtDigest(targetImageTag, targetDigest);');
  expect(cli).toContain('await assertRunningAppImage(directory, mode, env.OR3_IMAGE);');
  expect(cli).toContain('The image tag may have been replaced; refusing to continue.');
});

test('candidate qualification runs against the final digest-bound manifest', () => {
  const candidate = readFileSync(CANDIDATE_WORKFLOW, 'utf8');
  const binding = candidate.indexOf('npm pkg set "or3Cloud.imageDigest=$IMAGE_DIGEST"');
  const qualification = candidate.indexOf('bun run check', binding);
  const packing = candidate.indexOf('npm pack --ignore-scripts', binding);
  expect(binding).toBeGreaterThan(-1);
  expect(qualification).toBeGreaterThan(binding);
  expect(packing).toBeGreaterThan(qualification);
  expect(candidate).toContain("tar -tzf \"$tarball\" | grep -x 'package/LICENSE' >/dev/null");
});

test('candidate qualification leaves deep browser and host builds off the critical path', () => {
  const candidate = readFileSync(CANDIDATE_WORKFLOW, 'utf8');
  const source = candidate.match(/^  source-validation:[\s\S]*?(?=^  [a-z-]+:)/m)?.[0];
  const builds = candidate.match(/^  build-(?:app|operator):[\s\S]*?(?=^  [a-z-]+:)/gm);
  const tools = candidate.match(/^  chat-tools:[\s\S]*?(?=^  [a-z-]+:)/m)?.[0];
  expect(source).toBeDefined();
  expect(source).not.toContain('playwright');
  expect(builds).toHaveLength(2);
  for (const build of builds ?? []) expect(build).toContain('needs: [identity, source-validation]');
  expect(tools).toContain('bun run test:e2e:chat-tools');
  expect(tools).toContain('bun run test:e2e:chat-tools:cloud');
  expect(candidate).not.toContain('bun run build');
  expect(candidate).not.toContain('performance:production-build:check');
  expect(candidate).toContain('Build and push the application image once');
});

test('release storage smokes persist canonical metadata before download', () => {
  for (const smokePath of [DOCKER_SMOKE, BROWSER_SMOKE]) {
    const smoke = readFileSync(smokePath, 'utf8');
    const commit = smoke.indexOf("'/api/storage/commit'");
    const sync = smoke.indexOf("'/api/sync/push'", commit);
    const download = smoke.indexOf("'/api/storage/presign-download'", sync);
    expect(commit).toBeGreaterThan(-1);
    expect(sync).toBeGreaterThan(commit);
    expect(download).toBeGreaterThan(sync);
  }
});

test('browser smoke reaches the mutation and invite-only policies it claims to check', () => {
  const smoke = readFileSync(BROWSER_SMOKE, 'utf8');
  expect(smoke).toContain("'x-or3-cloud-intent': 'mutation'");
  const probe = storageProbe('fixture-workspace', 'fixture-hash', 31, 'probe.png');
  expect(probe.commit({ storageId: 'fixture-object', intentId: 'fixture-reservation' })).toEqual({
    workspace_id: 'fixture-workspace', hash: 'fixture-hash', storage_id: 'fixture-object',
    intent_id: 'fixture-reservation', storage_provider_id: 'fs', size_bytes: 31,
    name: 'probe.png', mime_type: 'image/png', kind: 'image',
  });
  expect(smoke).toContain('Enter an invite code to create an account.');
});

test('compose.yaml hardens the or3 container', () => {
  const compose = asset('compose.yaml');
  expect(compose).toContain('no-new-privileges:true');
  expect(compose).toContain('cap_drop:');
  expect(compose).toContain('- ALL');
  expect(compose).toContain('read_only: true');
  expect(compose).toContain('/tmp:size=256m');
  expect(compose).toContain('max-size: "10m"');
  expect(compose).toContain('max-file: "3"');
});

test('runtime entrypoint maps managed registration policy into Nuxt runtime config', () => {
  const entrypoint = readFileSync(RUNTIME_ENTRYPOINT, 'utf8');
  expect(entrypoint).toContain("const registrationMode = firstDefined(env.OR3_AUTH_REGISTRATION_MODE, 'open');");
  expect(entrypoint).toContain('NUXT_AUTH_REGISTRATION_MODE');
  expect(entrypoint).toContain("const autoProvision = firstDefined(env.OR3_AUTH_AUTO_PROVISION, 'true');");
  expect(entrypoint).toContain('NUXT_AUTH_AUTO_PROVISION');
  expect(entrypoint).toContain('const bootstrapEmail = firstDefined(env.OR3_BASIC_AUTH_BOOTSTRAP_EMAIL);');
  expect(entrypoint).toContain('NUXT_AUTH_BOOTSTRAP_EMAIL');
  expect(entrypoint).toContain('const inviteTokenSecret = firstDefined(env.OR3_AUTH_INVITE_TOKEN_SECRET);');
  expect(entrypoint).toContain('NUXT_AUTH_INVITE_TOKEN_SECRET');
});

test('runtime entrypoint preserves explicit Nuxt settings while translating OR3 defaults', () => {
  const probe = [
    'NUXT_AUTH_ENABLED',
    'NUXT_AUTH_PROVIDER',
    'NUXT_AUTH_REGISTRATION_MODE',
    'NUXT_AUTH_AUTO_PROVISION',
    'NUXT_AUTH_BOOTSTRAP_EMAIL',
    'NUXT_AUTH_INVITE_TOKEN_SECRET',
    'NUXT_SYNC_ENABLED',
    'NUXT_STORAGE_ENABLED',
    'NUXT_ADMIN_AUTH_JWT_SECRET',
    'NUXT_ADMIN_ALLOW_RESTART',
    'NUXT_BACKGROUND_JOBS_ENABLED',
    'NUXT_PUBLIC_BACKGROUND_STREAMING_ENABLED',
    'NUXT_BACKGROUND_JOBS_STORAGE_PROVIDER',
    'NUXT_BACKGROUND_JOBS_MAX_CONCURRENT_JOBS',
    'NUXT_BACKGROUND_JOBS_MAX_CONCURRENT_JOBS_PER_USER',
    'NUXT_BACKGROUND_JOBS_JOB_TIMEOUT_MS',
    'NUXT_BACKGROUND_JOBS_ENCRYPTION_KEY',
    'NUXT_ADMIN_PLUGIN_CONNECTION_SECRET',
    'NUXT_ADMIN_LIBRARY_LINK_SECRET',
    'NUXT_ADMIN_PLUGIN_ALLOWED_MODELS',
    'NUXT_ADMIN_PLUGIN_MODEL_PRICES'
  ];
  const result = spawnSync(process.execPath, [
    RUNTIME_ENTRYPOINT,
    process.execPath,
    '-e',
    `process.stdout.write(JSON.stringify(Object.fromEntries(${JSON.stringify(probe)}.map((name) => [name, process.env[name]]))))`
  ], {
    encoding: 'utf8',
    env: {
      SSR_AUTH_ENABLED: 'true',
      AUTH_PROVIDER: 'basic-auth',
      OR3_AUTH_REGISTRATION_MODE: 'invite_only',
      OR3_AUTH_AUTO_PROVISION: 'false',
      OR3_BASIC_AUTH_BOOTSTRAP_EMAIL: 'admin@example.com',
      OR3_AUTH_INVITE_TOKEN_SECRET: 'invite-secret',
      OR3_CLOUD_SYNC_ENABLED: 'true',
      OR3_CLOUD_STORAGE_ENABLED: 'true',
      OR3_BACKGROUND_STREAMING_ENABLED: 'true',
      OR3_BACKGROUND_STREAMING_PROVIDER: 'convex',
      OR3_BACKGROUND_MAX_JOBS: '8',
      OR3_BACKGROUND_MAX_JOBS_PER_USER: '3',
      OR3_BACKGROUND_JOB_TIMEOUT: '45',
      OR3_BASIC_AUTH_JWT_SECRET: 'basic-auth-secret',
      OR3_BACKGROUND_ENCRYPTION_KEY: 'runtime-background-secret-at-least-32-characters',
      OR3_ADMIN_ALLOW_RESTART: 'true',
      OR3_PLUGIN_CONNECTION_SECRET: 'runtime-plugin-connection-secret',
      OR3_LIBRARY_LINK_SECRET: 'runtime-library-link-secret',
      OR3_PLUGIN_ALLOWED_MODELS: 'vendor/alpha,vendor/beta',
      OR3_PLUGIN_MODEL_PRICES: '{"vendor/alpha":{"promptPerMillion":1,"completionPerMillion":2}}',
      NUXT_ADMIN_AUTH_JWT_SECRET: 'explicit-admin-secret',
      NUXT_AUTH_PROVIDER: 'custom'
    }
  });

  expect(result.status).toBe(0);
  expect(JSON.parse(result.stdout)).toEqual({
    NUXT_AUTH_ENABLED: 'true',
    NUXT_AUTH_PROVIDER: 'custom',
    NUXT_AUTH_REGISTRATION_MODE: 'invite_only',
    NUXT_AUTH_AUTO_PROVISION: 'false',
    NUXT_AUTH_BOOTSTRAP_EMAIL: 'admin@example.com',
    NUXT_AUTH_INVITE_TOKEN_SECRET: 'invite-secret',
    NUXT_SYNC_ENABLED: 'true',
    NUXT_STORAGE_ENABLED: 'true',
    NUXT_ADMIN_AUTH_JWT_SECRET: 'explicit-admin-secret',
    NUXT_ADMIN_ALLOW_RESTART: 'true',
    NUXT_BACKGROUND_JOBS_ENABLED: 'true',
    NUXT_PUBLIC_BACKGROUND_STREAMING_ENABLED: 'true',
    NUXT_BACKGROUND_JOBS_STORAGE_PROVIDER: 'convex',
    NUXT_BACKGROUND_JOBS_MAX_CONCURRENT_JOBS: '8',
    NUXT_BACKGROUND_JOBS_MAX_CONCURRENT_JOBS_PER_USER: '3',
    NUXT_BACKGROUND_JOBS_JOB_TIMEOUT_MS: '45000',
    NUXT_BACKGROUND_JOBS_ENCRYPTION_KEY: 'runtime-background-secret-at-least-32-characters',
    NUXT_ADMIN_PLUGIN_CONNECTION_SECRET: 'runtime-plugin-connection-secret',
    NUXT_ADMIN_LIBRARY_LINK_SECRET: 'runtime-library-link-secret',
    NUXT_ADMIN_PLUGIN_ALLOWED_MODELS: 'vendor/alpha,vendor/beta',
    NUXT_ADMIN_PLUGIN_MODEL_PRICES: '{"vendor/alpha":{"promptPerMillion":1,"completionPerMillion":2}}'
  });
});

test('compose.public.yaml pins Caddy to an exact digest', () => {
  const compose = asset('compose.public.yaml');
  expect(compose).toMatch(/image: caddy:2\.10\.\d+-alpine@sha256:[0-9a-f]{64}/);
});

test('compose.public.yaml hardens the Caddy container', () => {
  const compose = asset('compose.public.yaml');
  expect(compose).toContain('no-new-privileges:true');
  expect(compose).toContain('cap_drop:');
  expect(compose).toContain('- ALL');
  expect(compose).toContain('cap_add:');
  expect(compose).toContain('- NET_BIND_SERVICE');
  expect(compose).toContain('read_only: true');
  expect(compose).toContain('/tmp:size=64m,noexec,nosuid');
  expect(compose).toContain('max-size: "10m"');
  expect(compose).toContain('max-file: "3"');
});

test('compose.public.yaml keeps the public proxy wiring intact', () => {
  const compose = asset('compose.public.yaml');
  expect(compose).toContain('condition: service_healthy');
  expect(compose).toContain('"80:80"');
  expect(compose).toContain('"443:443"');
  expect(compose).toContain('"443:443/udp"');
  expect(compose).toContain('./Caddyfile:/etc/caddy/Caddyfile:ro');
  expect(compose).toContain('caddy-data:/data');
  expect(compose).toContain('caddy-config:/config');
  expect(compose).toContain('restart: unless-stopped');
});

// Recovery evidence must not be inferred from successful app health. Projection
// cannot leak pending credentialReset.env, host paths, or arbitrary receipts.
test('recovery status distinguishes reported snapshots from verified component coverage', async () => {
  const { projectRecoveryState } = await import('../assets/dashboard-operator.mjs');
  const state = {
    appVersion: '0.1.107', updatedAt: '2026-11-06T00:00:00Z',
    rollback: { backupId: 'backup-safe', createdAt: '2026-11-05T00:00:00Z' },
    lastReceipt: { checks: [{ code: 'public-health', status: 'passed' }] },
    incompleteOperation: { id: 'update-1', operation: 'update', startedAt: '2026-11-06T00:00:00Z', credentialReset: { nextEnv: { SECRET: 'private' } } },
  };
  const result = projectRecoveryState(state);
  expect(result.snapshot).toMatchObject({ id: 'backup-safe', verification: 'operator_reported' });
  expect(result.coverage.every(row => row.status === 'unknown')).toBe(true);
  expect(result.coverage.map(row => row.component)).toEqual(['canonical', 'auth', 'files', 'configuration', 'billing_trials_support', 'credential_escrow', 'independent_copy']);
  expect(result.lastRecoveryTestAt).toBeNull();
  expect(result.incompleteOperation).toMatchObject({ id: 'update-1', operation: 'update' });
  expect(JSON.stringify(result)).not.toContain('private');
});
