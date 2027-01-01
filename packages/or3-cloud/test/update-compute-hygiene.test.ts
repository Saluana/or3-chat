// VPS disk and compute hygiene: the update disk preflight, superseded release
// image pruning, and the bounded logs and health checks of the Compose files.
import { afterEach, expect, setDefaultTimeout, spyOn, test } from 'bun:test';
import * as filesystem from 'node:fs/promises';
import { readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { assessBackupDiskSpace, assessUpdate, pruneStaleReleaseImages, selectStaleReleaseImages, updateCommand } from '../src/commands/update';
import { PACKAGE_VERSION } from '../src/package-info';
import { NEW_DIGEST, OLD_DIGEST, REPOSITORY, createSandbox } from './process-harness';
import type { Sandbox } from './process-harness';

// Some tests drive a complete real CLI update.
setDefaultTimeout(30_000);

const sandboxes: Sandbox[] = [];
async function sandbox() {
  const created = await createSandbox();
  sandboxes.push(created);
  return created;
}
afterEach(async () => {
  await Promise.all(sandboxes.splice(0).map((entry) => entry.cleanup()));
});

const GiB = 1024 ** 3;
const hash = (character: string) => `sha256:${character.repeat(64)}`;
const image = (id: string, tag: string, digest = '<none>', repository = REPOSITORY) => ({ id: hash(id), repository, tag, digest });
const listing = (images: ReturnType<typeof image>[]) => images
  .map((entry) => `${JSON.stringify({ ID: entry.id, Repository: entry.repository, Tag: entry.tag, Digest: entry.digest })}\n`)
  .join('');
const REPOSITORIES = new Set([REPOSITORY, 'or3-chat']);

test('low backup disk space is reported instead of always passing', () => {
  expect(assessBackupDiskSpace(40 * GiB)).toEqual({ check: expect.objectContaining({ status: 'passed' }) });
  expect(assessBackupDiskSpace(4 * GiB).finding).toBeUndefined();

  const low = assessBackupDiskSpace(3 * GiB);
  expect(low.check.status).toBe('passed');
  expect(low.finding).toMatchObject({ code: 'backup-filesystem-space-low', severity: 'warning' });
  expect(assessBackupDiskSpace(2 * GiB).check.status).toBe('passed');

  const full = assessBackupDiskSpace(2 * GiB - 1);
  expect(full.check.status).toBe('failed');
  expect(full.finding).toMatchObject({ code: 'backup-filesystem-space-insufficient', severity: 'blocker' });
  // A no-op writes nothing, so a full disk must not turn it into a failure.
  expect(assessBackupDiskSpace(GiB, true).finding?.severity).toBe('warning');
});

test('a full backup disk refuses the update before any pull or state change', async () => {
  const fixture = await sandbox();
  const before = await fixture.readStateText();
  const disk = spyOn(filesystem, 'statfs').mockResolvedValue({ bavail: GiB / 4096, bsize: 4096 } as Awaited<ReturnType<typeof filesystem.statfs>>);
  const previousPath = process.env.PATH;
  process.env.PATH = `${join(fixture.root, 'bin')}:${previousPath}`;
  try {
    const assessment = await assessUpdate(fixture.directory, PACKAGE_VERSION);
    expect(assessment.checks).toContainEqual(expect.objectContaining({ code: 'backup-filesystem-space', status: 'failed' }));
    expect(assessment.findings).toContainEqual(expect.objectContaining({ code: 'backup-filesystem-space-insufficient', severity: 'blocker' }));
    await expect(updateCommand(fixture.directory, {})).rejects.toThrow('backup-filesystem-space-insufficient');
  } finally {
    process.env.PATH = previousPath;
    disk.mockRestore();
  }
  expect(await fixture.readStateText()).toBe(before);
  expect(await fixture.backupIds()).toEqual([]);
  expect((await fixture.trace()).filter((args) => args[0] === 'pull')).toEqual([]);
});

test('pruning selects only release images that nothing references', () => {
  const images = [
    image('1', PACKAGE_VERSION, NEW_DIGEST), // active release
    image('2', '<none>', OLD_DIGEST), // rollback release, pulled by digest
    image('3', '0.1.60'), // sibling container, by tag
    image('4', '0.1.61', hash('e')), // sibling container, by image ID only
    image('5', `${PACKAGE_VERSION}-operator`, hash('5')), // operator awaiting handoff
    image('6', '0.1.50', hash('6')), // stale, tagged
    image('7', '<none>', hash('7')), // stale, untagged
    image('8', '0.1.40', hash('8')), // also named outside the release repositories
    image('8', 'mine', hash('8'), 'registry.example.test/private/chat'),
    image('9', 'latest', '<none>', 'postgres'), // unrelated image
  ];
  const inUse = [
    `${REPOSITORY}:${PACKAGE_VERSION}@${NEW_DIGEST}`,
    `${REPOSITORY}@${OLD_DIGEST}`,
    `${REPOSITORY}:0.1.60`,
    hash('4'),
    `${REPOSITORY}:${PACKAGE_VERSION}-operator`,
  ];
  expect(selectStaleReleaseImages(images, REPOSITORIES, inUse)).toEqual([
    { id: hash('6'), references: [`${REPOSITORY}:0.1.50`, `${REPOSITORY}@${hash('6')}`] },
    { id: hash('7'), references: [`${REPOSITORY}@${hash('7')}`] },
  ]);
});

function scriptedDocker(answer: (args: string[]) => { ok?: boolean; stdout?: string; stderr?: string }) {
  const calls: string[][] = [];
  const execute = async (command: string, args: string[]) => {
    calls.push(args);
    return { ok: true, stdout: '', stderr: '', command, exitCode: 0, ...answer(args) };
  };
  return { calls, execute, removals: () => calls.filter((args) => args[0] === 'image' && args[1] === 'rm') };
}

const INSTALLED = [
  image('1', PACKAGE_VERSION, NEW_DIGEST),
  image('2', '<none>', OLD_DIGEST),
  image('3', '0.1.60'),
  image('6', '0.1.50'),
  image('7', '0.1.49'),
];
const answerInstalled = (args: string[]) => {
  if (args[0] === 'image' && args[1] === 'ls') return { stdout: listing(INSTALLED) };
  if (args[0] === 'ps') return { stdout: `sibling000001 ${REPOSITORY}:0.1.60\n` };
  if (args[0] === 'inspect') return { stdout: `${hash('3')}\n` };
  return {};
};

test('pruning never forces removal and carries on when Docker refuses one image', async () => {
  const docker = scriptedDocker((args) => (args[1] === 'rm' && args[2] === `${REPOSITORY}:0.1.50`
    ? { ok: false, stderr: 'conflict: image is being used' }
    : answerInstalled(args)));
  const keep = [`${REPOSITORY}@${NEW_DIGEST}`, `${REPOSITORY}@${OLD_DIGEST}`];

  expect(await pruneStaleReleaseImages(keep, REPOSITORIES, docker.execute)).toEqual({ removed: 1, refused: 1 });

  expect(docker.removals()).toEqual([
    ['image', 'rm', `${REPOSITORY}:0.1.50`],
    ['image', 'rm', `${REPOSITORY}:0.1.49`],
  ]);
  expect(docker.calls[0]).toContain('label=org.opencontainers.image.source=https://github.com/Saluana/or3-chat');
});

test('pruning removes nothing when images or containers cannot be listed', async () => {
  for (const failing of ['image ls', 'ps', 'inspect']) {
    const docker = scriptedDocker((args) => (args.join(' ').startsWith(failing)
      ? { ok: false, stderr: 'daemon unavailable' }
      : answerInstalled(args)));
    await expect(pruneStaleReleaseImages([], REPOSITORIES, docker.execute)).rejects.toThrow('daemon unavailable');
    expect(docker.removals()).toEqual([]);
  }
});

/** Teaches the harness Docker stand-in the four commands that pruning uses. */
async function withHostImages(fixture: Sandbox) {
  const docker = join(fixture.root, 'bin', 'docker');
  const fallback = `${docker}-fixture`;
  const removals = join(fixture.root, 'removals.log');
  await rename(docker, fallback);
  const images = listing([
    image('1', PACKAGE_VERSION, NEW_DIGEST),
    image('2', '<none>', OLD_DIGEST),
    image('3', '0.1.60', hash('3')),
    image('4', '0.1.61', hash('e')),
    image('6', '0.1.50', hash('6')),
    image('7', '<none>', hash('7')),
  ]);
  const containers = `sibling000001 ${REPOSITORY}:0.1.60\nsibling000002 staging-app:latest\n`;
  await writeFile(docker, `#!/usr/bin/env bun
import { appendFileSync } from 'node:fs';
const args = process.argv.slice(2);
if (args[0] === 'image' && args[1] === 'ls') process.stdout.write(${JSON.stringify(images)});
else if (args[0] === 'ps' && args[1] === '-a') process.stdout.write(${JSON.stringify(containers)});
else if (args[0] === 'inspect' && args.at(-1).startsWith('sibling')) process.stdout.write(${JSON.stringify(`${hash('3')}\n${hash('4')}\n`)});
else if (args[0] === 'image' && args[1] === 'rm') appendFileSync(${JSON.stringify(removals)}, args.slice(2).join(' ') + '\\n');
else process.exit(Bun.spawnSync([${JSON.stringify(fallback)}, ...args], { stdin: 'inherit', stdout: 'inherit', stderr: 'inherit' }).exitCode);
`, { mode: 0o755 });
  return async () => (await readFile(removals, 'utf8').catch(() => '')).split('\n').filter(Boolean);
}

test('a committed update removes stale images but not the rollback or sibling images', async () => {
  const fixture = await sandbox();
  const removed = await withHostImages(fixture);
  const result = await fixture.cli(['update']);
  expect(result.exitCode, result.output).toBe(0);
  expect(await removed()).toEqual([
    `${REPOSITORY}:0.1.50`,
    `${REPOSITORY}@${hash('6')}`,
    `${REPOSITORY}@${hash('7')}`,
  ]);
  expect(result.stdout).toContain('Pruned 2 old OR3 image(s).');
  expect((await fixture.readState()).rollback?.imageDigest).toBe(OLD_DIGEST);
});

test('pruning is skipped when images cannot be pulled again, and its failure never fails an update', async () => {
  const offline = await sandbox();
  const removed = await withHostImages(offline);
  const skipped = await offline.cli(['update'], { env: { OR3_CLOUD_SKIP_PULL: 'true' } });
  expect(skipped.exitCode, skipped.output).toBe(0);
  expect(await removed()).toEqual([]);

  // The unmodified stand-in refuses `image ls`.
  const fixture = await sandbox();
  const result = await fixture.cli(['update']);
  expect(result.exitCode, result.output).toBe(0);
  expect(result.stdout).toContain('Old OR3 images were not pruned');
  expect(result.stdout).toContain(`OR3 updated to ${PACKAGE_VERSION}`);
  expect((await fixture.readState()).incompleteOperation).toBeUndefined();
});

test('every Compose service bounds its logs and checks health sparingly', async () => {
  type Service = { logging?: unknown; healthcheck?: { test: string[]; interval: string } };
  for (const file of ['../assets/compose.yaml', '../../../compose.yaml', '../../../compose.public.yaml']) {
    const compose = Bun.YAML.parse(await readFile(join(import.meta.dir, file), 'utf8')) as { services: Record<string, Service> };
    expect(Object.keys(compose.services).length, file).toBeGreaterThan(0);
    for (const [name, service] of Object.entries(compose.services)) {
      expect(service.logging, `${file} ${name}`).toEqual({ driver: 'json-file', options: { 'max-size': '10m', 'max-file': '3' } });
      if (name === 'caddy' && !service.healthcheck) continue;
      expect(service.healthcheck?.interval, `${file} ${name}`).toBe('30s');
      // The distroless runtime has no `node` on PATH.
      expect(service.healthcheck?.test, `${file} ${name}`).not.toContain('node');
    }
  }
});
