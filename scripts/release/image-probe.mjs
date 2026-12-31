import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';

// Name every docker run so even a killed CLI can clean up its container.
export function probeCommand(kind, executable, commandArgs) {
  const container = executable === 'docker' && commandArgs[0] === 'run';
  const name = container ? `or3-${kind}-qualification-${randomUUID()}` : null;
  const actual = name ? [commandArgs[0], '--name', name, ...commandArgs.slice(1)] : commandArgs;
  const result = spawnSync(executable, actual, { encoding: 'utf8', timeout: 300_000, killSignal: 'SIGKILL' });
  if (!result.error && result.status === 0) return result.stdout.trim();

  const label = kind === 'arm' ? 'Arm64 runtime probe' : 'Image contract check';
  let message = `${label} failed: ${result.error?.message ?? result.stderr ?? ''}`;
  if (name) {
    const cleanup = spawnSync('docker', ['rm', '-f', name], { encoding: 'utf8', timeout: 30_000, killSignal: 'SIGKILL' });
    if (cleanup.error || cleanup.status !== 0) message += `; container cleanup was not confirmed for ${name}`;
  }
  throw new Error(message);
}
