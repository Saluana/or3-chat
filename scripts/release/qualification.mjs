import { writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';

export const candidateFlags = ['--source-sha', '--run-id', '--candidate-digest', '--qualification-out'];
export const operatorFlags = ['--operator', '--operator-digest'];

// Every qualification option takes one value. Reject ambiguity before running probes.
export function qualificationFlags(args, names) {
  const flags = {};
  for (let i = 0; i < args.length; i += 2) {
    const name = args[i];
    const value = args[i + 1];
    if (!names.includes(name) || Object.hasOwn(flags, name) || !value || value.startsWith('--')) return null;
    flags[name] = value;
  }
  return flags;
}

export function candidateIdentity(image, flags, { requireOperator = false } = {}) {
  const match = image?.match(/^ghcr\.io\/saluana\/or3-chat:candidate-(clerk-s3-)?(\d+\.\d+\.\d+)-([0-9a-f]{40})@(sha256:[0-9a-f]{64})$/);
  if (!match) return null;
  const [, launch, version, sourceSha, candidateDigest] = match;
  const profile = launch ? 'clerk-sqlite-s3' : 'basic-sqlite-fs';
  const workflowRunId = flags['--run-id'];
  if (profile !== flags['--profile'] || sourceSha !== flags['--source-sha'] ||
      candidateDigest !== flags['--candidate-digest'] || !/^\d+$/.test(workflowRunId ?? '') ||
      !flags['--qualification-out']) return null;
  const identity = { profile, version, sourceSha, workflowRunId, candidateDigest };
  if (requireOperator) {
    const operatorDigest = flags['--operator-digest'];
    if (!/^sha256:[0-9a-f]{64}$/.test(operatorDigest ?? '') ||
        flags['--operator'] !== `ghcr.io/saluana/or3-chat:candidate-operator-${version}-${sourceSha}@${operatorDigest}`) return null;
    identity.operatorCandidateDigest = operatorDigest;
  }
  return identity;
}

export function qualificationResult(check, identity, tarballSha256) {
  const { profile, sourceSha, workflowRunId, candidateDigest, operatorCandidateDigest } = identity;
  return {
    schemaVersion: 1, profile, check, result: 'passed', sourceSha, workflowRunId, candidateDigest,
    ...(operatorCandidateDigest && { operatorCandidateDigest }),
    ...(tarballSha256 && { tarballSha256 }),
  };
}

export function writeQualification(output, artifact, mode) {
  return writeFile(resolve(output), JSON.stringify(artifact, null, 2) + '\n', { flag: 'wx', mode });
}
