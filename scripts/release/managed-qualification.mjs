// Only the disposable Basic/SQLite/filesystem deployment is qualified for
// managed lifecycle and browser journeys, including when testing two images.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFile, realpath } from 'node:fs/promises';
import { resolve } from 'node:path';
import { candidateFlags, operatorFlags } from './qualification.mjs';

export const managedFlags = [...candidateFlags, ...operatorFlags, '--deployment', '--image', '--tarball'];

export async function disposableDeployment(path, label) {
  const deployment = resolve(path);
  if (process.env.GITHUB_ACTIONS !== 'true' || !process.env.RUNNER_TEMP ||
      await realpath(deployment) !== resolve(await realpath(process.env.RUNNER_TEMP), 'or3-cloud-candidate')) {
    throw new Error(`${label} requires the disposable Actions candidate deployment.`);
  }
  return deployment;
}

export function command(executable, args) {
  return execFileSync(executable, args, {
    encoding: 'utf8', timeout: 60_000, killSignal: 'SIGKILL', maxBuffer: 2 * 1024 * 1024,
  }).trim();
}

export async function hashTarball(tarball) {
  return createHash('sha256').update(await readFile(tarball)).digest('hex');
}

export function assertPackedCandidate(tarball, identity, label) {
  const packed = JSON.parse(command('tar', ['-xOf', tarball, 'package/package.json']));
  if (packed.name !== '@or3/cloud' || packed.version !== identity.version ||
      packed.or3Cloud?.sourceRevision !== identity.sourceSha ||
      packed.or3Cloud?.imageDigest !== identity.candidateDigest ||
      packed.or3Cloud?.operatorImageDigest !== identity.operatorCandidateDigest) {
    throw new Error(`${label} package identity mismatch.`);
  }
}

export async function deploymentState(deployment, label) {
  const state = JSON.parse(await readFile(resolve(deployment, '.or3-cloud/state.json'), 'utf8'));
  if (![1, 2].includes(state.schemaVersion) || state.mode !== 'local' || state.port !== 3017 ||
      !state.deploymentId || !state.composeProject || state.incompleteOperation) {
    throw new Error(`${label} deployment state mismatch.`);
  }
  return state;
}

export function inspectContainer(id) {
  return JSON.parse(command('docker', ['inspect', '--format', '{{json .}}', id]));
}

export function inspectServices(deployment, state, { missing, mismatch }) {
  const compose = ['compose', '--project-directory', deployment, '--env-file', resolve(deployment, '.env'),
    '-f', resolve(deployment, 'compose.yaml'), '-f', resolve(deployment, 'compose.operator.yaml')];
  const ids = ['or3', 'or3-operator'].map((service) => command('docker', [...compose, 'ps', '-q', service]));
  if (ids.some((id) => !id || /\s/.test(id)) || ids[0] === ids[1]) throw new Error(missing);
  const containers = ids.map(inspectContainer);
  for (const container of containers) {
    const labels = container.Config?.Labels;
    if (!container.State?.Running || !container.Image || !container.Config?.Image ||
        labels?.['io.or3.cloud.deployment-id'] !== state.deploymentId ||
        labels?.['com.docker.compose.project'] !== state.composeProject) {
      throw new Error(mismatch);
    }
  }
  return { ids, containers };
}

export function assertBasicHealth(id, message) {
  const probe = `
    fetch('http://127.0.0.1:3000/api/health?deep=true', { signal: AbortSignal.timeout(15000) })
      .then(async (response) => {
        if (!response.ok) process.exit(1);
        const { status, providers } = await response.json();
        console.log(JSON.stringify({ status, providers }));
      }).catch(() => process.exit(1));`;
  const health = JSON.parse(command('docker', ['exec', id, '/nodejs/bin/node', '-e', probe]));
  if (health.status !== 'ok' || health.providers?.auth?.provider !== 'basic-auth' ||
      health.providers?.sync?.provider !== 'sqlite' || health.providers?.storage?.provider !== 'fs') {
    throw new Error(message);
  }
}
