import { basename, resolve } from 'node:path';
import { adoptCommand } from '../commands/adopt';
import { backupCommand } from '../commands/backup';
import { credentialsCommand } from '../commands/credentials';
import { doctorCommand } from '../commands/doctor';
import { initCommand } from '../commands/init';
import { restartCommand, startCommand, stopCommand } from '../commands/lifecycle';
import { recoverCommand } from '../commands/recover';
import { removeCommand } from '../commands/remove';
import { restoreCommand } from '../commands/restore';
import { rollbackCommand } from '../commands/rollback';
import { logsCommand, statusCommand } from '../commands/status';
import { updateCommand, updatePreviewCommand } from '../commands/update';
import { verifyCommand, verifyReadOnlyCommand } from '../commands/verify';
import { vaultKeyCommand } from '../commands/vault-key';
import { type CloudCommand, type Flags, type ParsedArgs, boolFlag, isCloudCommand, requireStringFlag, verifyIsReadOnly } from './args';

type Handler = (directory: string, args: ParsedArgs) => Promise<void>;

const mutations = {
  init: (_, { positionals, flags }) => initCommand(positionals, flags),
  adopt: (_, { positionals, flags }) => adoptCommand(positionals, flags),
  update: (dir, { flags }) => boolFlag(flags, 'dry-run') ? updatePreviewCommand(dir, flags) : updateCommand(dir, flags),
  backup: (dir, { positionals, flags }) => backupCommand(dir, positionals, flags),
  'vault-key': (dir, { positionals, flags }) => vaultKeyCommand(dir, positionals, flags),
  restore: (dir, { flags, positionals }) => restoreCommand(dir, flags, positionals),
  rollback: (dir, { flags }) => rollbackCommand(dir, flags),
  credentials: (dir, { positionals, flags }) => credentialsCommand(dir, positionals, flags),
  verify: (dir, { flags, positionals }) => verifyIsReadOnly(flags) ? verifyReadOnlyCommand(dir, flags) : verifyCommand(dir, flags, positionals),
  recover: (dir, { flags }) => recoverCommand(dir, flags),
  start: dir => startCommand(dir),
  stop: dir => stopCommand(dir),
  restart: dir => restartCommand(dir),
  remove: (dir, { flags }) => removeCommand(dir, flags),
} satisfies Partial<Record<CloudCommand, Handler>>;

export const MUTATING_COMMANDS = new Set(Object.keys(mutations));

const handlers = {
  ...mutations,
  doctor: dir => doctorCommand(dir),
  status: (dir, { flags }) => statusCommand(dir, flags),
  logs: (dir, { flags, positionals }) => logsCommand(dir, flags, positionals),
} satisfies Record<CloudCommand, Handler>;

export function mutationDirectory(command: string, positionals: string[], flags: Flags) {
  if (command === 'init') return resolve(process.cwd(), positionals[0] ?? 'or3-cloud');
  if (command === 'adopt') {
    const sourceDirectory = requireStringFlag(flags, 'from');
    return resolve(process.cwd(), positionals[0] ?? `${basename(sourceDirectory)}-managed`);
  }
  return process.cwd();
}

/**
 * Read-only previews and verification bypass the deployment lease entirely;
 * they must never acquire, reclaim, or rewrite the single-writer lock.
 */
export function requiresMutationLease(command: string, parsed: ParsedArgs) {
  const readOnlyInvocation = (command === 'verify' && verifyIsReadOnly(parsed.flags))
    || (command === 'update' && boolFlag(parsed.flags, 'dry-run'))
    || (command === 'recover' && boolFlag(parsed.flags, 'dry-run'))
    // Backup inventory is an observation: it must not acquire or reclaim the
    // mutation lease while an operation is pending.
    || (command === 'backup' && parsed.positionals[0] === 'list');
  return !readOnlyInvocation && MUTATING_COMMANDS.has(command);
}

export async function dispatchCommand(command: string, parsed: ParsedArgs) {
  if (!isCloudCommand(command)) throw new Error(`Unknown command "${command}". Run npx @or3/cloud --help.`);
  return handlers[command](process.cwd(), parsed);
}
