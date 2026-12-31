#!/usr/bin/env node
// Identity boundaries for the candidate workflow. Successful mandatory
// workflow steps, not this finalizer, establish the lifecycle sequence.
import { readFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { candidateIdentity, qualificationFlags, qualificationResult, writeQualification } from './qualification.mjs';
import {
  assertBasicHealth, assertPackedCandidate, command, deploymentState, disposableDeployment,
  hashTarball, inspectServices, managedFlags,
} from './managed-qualification.mjs';

const [action, ...args] = process.argv.slice(2);
const names = [...managedFlags, '--previous-version', '--inputs', '--baseline', '--browser'];
const flags = qualificationFlags(args, names);
if (!flags) throw new Error('Invalid lifecycle evidence arguments.');
const actions = ['begin', 'baseline', 'assert-baseline', 'candidate-history', 'reupgrade-history', 'finish'];
if (!actions.includes(action) || names.some((name) => !flags[name])) throw new Error('Incomplete lifecycle evidence arguments.');
const image = flags['--image'], operator = flags['--operator'], tarball = resolve(flags['--tarball']);
const previousVersion = flags['--previous-version'];
const identity = candidateIdentity(image, { ...flags, '--profile': 'basic-sqlite-fs' }, { requireOperator: true });
if (!identity || previousVersion !== '0.1.116' || previousVersion === identity.version) throw new Error('Invalid lifecycle candidate or baseline identity.');
const { sourceSha, workflowRunId, candidateDigest, operatorCandidateDigest, version } = identity;
const deployment = await disposableDeployment(flags['--deployment'], 'Lifecycle evidence');
const repo = 'ghcr.io/saluana/or3-chat';
const inputs = { sourceSha, workflowRunId, candidateDigest, operatorCandidateDigest, image, operator, version, previousVersion, tarballSha256: await hashTarball(tarball) };
const inputPath = resolve(flags['--inputs']), baselinePath = resolve(flags['--baseline']);
if (action === 'begin') {
  assertPackedCandidate(tarball, identity, 'Lifecycle');
  await writeFile(inputPath, JSON.stringify(inputs), { flag: 'wx', mode: 0o600 });
  process.exit(0);
}
if (JSON.stringify(JSON.parse(await readFile(inputPath, 'utf8'))) !== JSON.stringify(inputs)) throw new Error('Lifecycle inputs changed.');
const state = await deploymentState(deployment, 'Lifecycle');
const { ids, containers } = inspectServices(deployment, state, {
  missing: 'Lifecycle services are missing.', mismatch: 'Lifecycle service identity mismatch.',
});
assertBasicHealth(ids[0], 'Lifecycle provider health mismatch.');
function baselineObservation() {
  const pinned = (ref, tag) => {
    if (typeof ref !== 'string') return null;
    const prefix = ref.startsWith(`${repo}@`) ? `${repo}@` : ref.startsWith(`${repo}:${tag}@`) ? `${repo}:${tag}@` : '';
    const digest = prefix && ref.slice(prefix.length);
    return /^sha256:[0-9a-f]{64}$/.test(digest) ? digest : null;
  };
  const appDigest = pinned(containers[0].Config.Image, previousVersion);
  const operatorDigest = pinned(containers[1].Config.Image, `${previousVersion}-operator`);
  if (state.appVersion !== previousVersion || !['sha256:f7e6c507f2fb944c91f285e976b69b578ff9a24cdb8ceeaf22db7e22c79de692','sha256:772975a54da5662fd08cf7627b352eea769006d7536123d766643a455b4c2364','sha256:8dcafc169a27579bb14c41097dc9efdecc2ce08bf7589dd96fbee3ecd222e34b'].includes(appDigest) || !appDigest || !operatorDigest || state.imageDigest !== appDigest || pinned(state.image, previousVersion) !== appDigest) throw new Error('Lifecycle baseline image mismatch.');
  for (const container of containers) {
    const inspected = JSON.parse(command('docker', ['image', 'inspect', '--format', '{{json .}}', container.Config.Image]));
    if (inspected.Id !== container.Image) throw new Error('Lifecycle baseline image ID mismatch.');
  }
  return { deploymentId: state.deploymentId, composeProject: state.composeProject, appVersion: state.appVersion, imageDigest: appDigest, services: containers.map((container, index) => ({ digest: index === 0 ? appDigest : operatorDigest, imageId: container.Image })) };
}
if (action === 'baseline') {
  await writeFile(baselinePath, JSON.stringify(baselineObservation()), { flag: 'wx', mode: 0o600 });
  process.exit(0);
}
const baseline = JSON.parse(await readFile(baselinePath, 'utf8'));
if (action === 'assert-baseline') {
  if (JSON.stringify(baselineObservation()) !== JSON.stringify(Object.fromEntries(Object.entries(baseline).filter(([key]) => !['candidateHistory','restoredLegacy','reupgradeHistory'].includes(key))))) throw new Error('Lifecycle restored baseline identity mismatch.');
  if (baseline.candidateHistory) {
    if (state.syncHistory?.certification !== 'legacy-snapshot' || state.syncHistory.historyIncarnation || !Array.isArray(state.pinnedHistoryBackups) || new Set(state.pinnedHistoryBackups).size < 2) throw new Error('Legacy rollback status/pins missing');
    baseline.restoredLegacy = true;
    await writeFile(baselinePath, JSON.stringify(baseline), {mode:0o600});
  }
  process.exit(0);
}
if (['candidate-history','reupgrade-history'].includes(action)) {
  const token = state.syncHistory?.historyIncarnation;
  if (state.appVersion !== version || state.syncHistory?.certification !== 'certified' || typeof token !== 'string' || !/^[\x00-\x7f]{1,128}$/.test(token)) throw new Error('Candidate history is not certified');
  if (action === 'candidate-history') baseline.candidateHistory = token;
  else {
    if (!baseline.restoredLegacy || !baseline.candidateHistory || token === baseline.candidateHistory) throw new Error('Re-upgrade did not initialize a fresh history');
    baseline.reupgradeHistory = token;
  }
  await writeFile(baselinePath, JSON.stringify(baseline), {mode:0o600});
  process.exit(0);
}
if (state.deploymentId !== baseline.deploymentId || state.composeProject !== baseline.composeProject || state.appVersion !== version || state.imageDigest !== candidateDigest || ![`${repo}@${candidateDigest}`, image].includes(state.image)) throw new Error('Lifecycle final deployment mismatch.');
for (const [index, ref, digest] of [[0, image, candidateDigest], [1, operator, operatorCandidateDigest]]) {
  if (![`${repo}@${digest}`, ref].includes(containers[index].Config.Image)) throw new Error('Lifecycle final running image mismatch.');
  const inspected = JSON.parse(command('docker', ['image', 'inspect', '--format', '{{json .}}', ref]));
  if (inspected.Id !== containers[index].Image || inspected.Config?.Labels?.['org.opencontainers.image.revision'] !== sourceSha || inspected.Config?.Labels?.['org.opencontainers.image.version'] !== version) throw new Error('Lifecycle final image labels mismatch.');
}
const expected = qualificationResult('browser', identity, inputs.tarballSha256);
const browser = JSON.parse(await readFile(resolve(flags['--browser']), 'utf8'));
if (Object.keys(browser).length !== Object.keys(expected).length || Object.entries(expected).some(([key, value]) => browser[key] !== value)) throw new Error('Lifecycle browser evidence mismatch.');
if (!baseline.candidateHistory || !baseline.restoredLegacy || !baseline.reupgradeHistory) throw new Error('rollback/re-upgrade history evidence missing');
await writeQualification(flags['--qualification-out'], { ...expected, check: 'lifecycle' }, 0o600);
