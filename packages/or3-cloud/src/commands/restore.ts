import { qualifyLegacySnapshot, requireHistoryResetTarget, supportsHistoryReset } from '../backup/history-incarnation';
import { createPreMutationSnapshot } from '../backup/create';
import { readAuthenticatedBackupConfig } from '../backup/config';
import { assertBackupSourceProfile, assertSupportedBackupProfile, validateBackupSyncSemantics, validateCanonicalBackupReferences } from '../backup/references';
import { assertExistingVaultCustody, assertVaultVolumesExist } from '../backup/vault';
import { preflightRemoteRestore } from '../backup/remote';
import { validateVolumeArchive } from '../backup/archive';
import { assertBackupMatchesDeployment, readManifest, resolveBackup } from '../backup/manifests';
import { assertRestoreFreeSpace, restoreBackupData, restorePreMutationSnapshot } from '../backup/restore';
import { boolFlag, type Flags } from '../cli/args';
import { imageAtDigest } from '../deployment/identity';
import { assertRestorableManagedAssets } from '../deployment/assets';
import type { LegacySnapshotPolicy, PendingOperation } from '../deployment/contracts';
import { parseEnv, secretValues } from '../deployment/env';
import { backupDirectory, deploymentPaths } from '../deployment/paths';
import { commitPreMutationRecovery } from '../deployment/recovery';
import {
  assertNoPending,
  clearPending,
  loadManaged,
  markPending,
  removeOperationRecordSafely,
  stateFromEnv,
  updatePending,
  writeState,
} from '../deployment/state-store';
import { ensureDocker } from '../runtime/docker';
import { assertSupportedHostArchitecture, imageDigest, pullAndRequireImage } from '../runtime/images';
import { managedVaultEnabled, startProject } from '../runtime/project';
import { restoreRequiresVolumeRecreation } from '../runtime/volumes';
import { readText } from '../util/fs';
import { id, now, redact } from '../util/primitives';

export function restoreCommand(directory: string, flags: Flags, positionals: string[]) {
  return replaceFromBackup(directory, flags, { operation: 'restore', positionals });
}

export function rollbackCommand(directory: string, flags: Flags) {
  return replaceFromBackup(directory, flags, { operation: 'rollback' });
}

async function replaceFromBackup(
  directory: string, flags: Flags,
  request: { operation: 'restore'; positionals: string[] } | { operation: 'rollback' },
) {
  const { operation } = request;
  if (!boolFlag(flags, 'yes')) {
    throw new Error(operation === 'restore'
      ? 'Restore replaces live data. Re-run with --yes after confirming the backup and data-loss boundary.'
      : 'Rollback restores the previous image and data snapshot. Re-run with --yes after confirming post-update data loss.');
  }
  await ensureDocker();
  const loaded = await loadManaged(directory);
  assertNoPending(loaded.state);
  const point = operation === 'rollback' ? loaded.state.rollback : undefined;
  if (operation === 'rollback' && !point) throw new Error('No immediate rollback point is recorded for this deployment.');
  const backupValue = request.operation === 'restore' ? request.positionals[0] : point!.backupId;
  if (request.operation === 'restore' && !backupValue) throw new Error('restore requires a backup ID or path.');
  const backupPath = await resolveBackup(loaded.directory, backupValue);
  const manifest = await readManifest(backupPath, loaded.directory);
  assertRestorableManagedAssets(manifest);
  if (point && (manifest.appVersion !== point.appVersion || manifest.image !== point.image || manifest.imageDigest !== point.imageDigest)) {
    throw new Error(`Rollback point ${point.backupId} no longer matches its recorded image/version. Refusing to mutate the deployment.`);
  }
  const backupConfig = await readAuthenticatedBackupConfig(backupPath, manifest);
  const backupEnv = parseEnv(backupConfig);
  if (backupEnv.OR3_VERSION !== manifest.appVersion || backupEnv.OR3_IMAGE !== manifest.image) {
    throw new Error(`Backup ${manifest.backupId} configuration does not match its manifest.`);
  }
  assertBackupMatchesDeployment(manifest, backupEnv, loaded.state, loaded.env);
  assertSupportedBackupProfile(loaded.env);
  await assertBackupSourceProfile(loaded.directory, loaded.state, loaded.env);
  const recreateDataVolume = restoreRequiresVolumeRecreation(loaded.env, backupEnv);
  let replacement: LegacySnapshotPolicy | undefined;
  if (point) {
    // The immediate rollback target may predate the history reset runtime.
    await pullAndRequireImage(point.image, point.imageDigest, 'Rollback');
    await assertSupportedHostArchitecture(point.image);
    const capable = await supportsHistoryReset(loaded.directory, imageAtDigest(manifest.image, manifest.imageDigest));
    if (capable) await requireHistoryResetTarget(loaded.directory, imageAtDigest(manifest.image, manifest.imageDigest));
    else replacement = await qualifyLegacySnapshot(loaded.directory, loaded.state, manifest, backupEnv, imageAtDigest(loaded.state.image, loaded.state.imageDigest), backupPath);
    console.warn(`Rollback discards ALL server changes after ${manifest.createdAt}; target ${point.appVersion} (${point.imageDigest}); abandoned incarnation ${loaded.state.syncHistory?.historyIncarnation ?? 'unknown'}. Current data will be preserved before extraction.`);
  } else {
    if (manifest.imageDigest) await pullAndRequireImage(manifest.image, manifest.imageDigest, `Backup ${manifest.backupId}`);
    await assertSupportedHostArchitecture(manifest.image);
    await requireHistoryResetTarget(loaded.directory, imageAtDigest(manifest.image, manifest.imageDigest));
  }
  await assertExistingVaultCustody(loaded.directory, loaded.state, manifest, backupPath, backupConfig);
  // Do this before recording a recovery operation: a capacity refusal has not
  // touched the live deployment and should not require an operator recovery.
  await assertRestoreFreeSpace(loaded.directory, loaded.state, loaded.env, manifest, backupPath);
  // Snapshot capture already stops the app. Refuse invalid archive inventories
  // before journaling or creating that snapshot; retain the later recheck too.
  await validateVolumeArchive(loaded.directory, loaded.state.mode, loaded.env, backupPath, backupEnv.OR3_STORAGE_FS_ROOT);
  if (!point) await validateBackupSyncSemantics(loaded.directory, { ...backupEnv, OR3_IMAGE: imageAtDigest(manifest.image, manifest.imageDigest) }, backupPath);
  const remotePreflight = manifest.schemaVersion === 2 ? await preflightRemoteRestore(loaded.directory, manifest, loaded.env, backupPath) : undefined;
  if (!point && manifest.schemaVersion === 1) await validateCanonicalBackupReferences(loaded.directory, { ...backupEnv, OR3_IMAGE: imageAtDigest(manifest.image, manifest.imageDigest) }, backupPath);
  const remoteReconcile = remotePreflight && 'uploaded' in remotePreflight ? remotePreflight : undefined;
  if (remoteReconcile) console.log(`S3 reconciliation added ${remoteReconcile.uploaded} objects and ${remoteReconcile.markersCreated} markers; added objects remain if ${operation} fails.`);
  const pending: PendingOperation = {
    id: id(operation),
    operation,
    startedAt: now(),
    message: point ? `Rolling back to ${point.appVersion}` : `Restoring backup ${manifest.backupId}`,
    backupId: point ? point.backupId : manifest.backupId,
    backupPath,
    backupDataSha256: manifest.dataSha256,
    backupConfigSha256: manifest.configSha256,
    targetVersion: manifest.appVersion,
    targetImage: manifest.image,
    targetImageDigest: manifest.imageDigest,
    recreateDataVolume,
    remoteReconcile,
    phase: 'prepared',
    ...(point && { explicitLossConsent: true }),
  };
  await markPending(loaded.directory, loaded.state, pending);
  try {
    const previousBackupId = id(`backup-before-${operation}`);
    await updatePending(loaded.directory, loaded.state, {
      previousBackupId,
      previousBackupPath: backupDirectory(loaded.directory, previousBackupId),
    });
    const previous = await createPreMutationSnapshot(loaded.directory, loaded.state, loaded.env, previousBackupId);
    await updatePending(loaded.directory, loaded.state, {
      previousBackupId: previous.backupId,
      previousBackupPath: previous.backupDir,
      phase: 'snapshot-created',
    });
    if (point) {
      loaded.state.pinnedHistoryBackups = [...new Set([...(loaded.state.pinnedHistoryBackups ?? []), point.backupId, previous.backupId])];
    }
    await updatePending(loaded.directory, loaded.state, { phase: 'target-mutating' });
    await restoreBackupData(loaded.directory, loaded.state, loaded.env, backupPath, {
      recreateDataVolume,
      ...(point && { previousSafetySnapshot: true, replacement }),
      beforeStart: () => updatePending(loaded.directory, loaded.state, { phase: 'starting-target' }),
    });
    const restoredEnv = parseEnv(await readText(deploymentPaths(loaded.directory).env));
    const digest = await imageDigest(restoredEnv.OR3_IMAGE);
    const nextState = stateFromEnv(loaded.directory, restoredEnv, loaded.state.mode, 'restore', digest);
    nextState.syncHistory = loaded.state.syncHistory;
    nextState.pinnedHistoryBackups = loaded.state.pinnedHistoryBackups;
    if (point) nextState.rollback = undefined;
    else nextState.lastError = undefined;
    // Terminal state first; the redundant mirror is warning-only housekeeping so
    // its failure cannot send a completed restore into the destructive handler.
    await writeState(loaded.directory, nextState);
    await removeOperationRecordSafely(loaded.directory, pending.id);
    if (point) {
      if (nextState.syncHistory?.certification === 'legacy-snapshot') console.warn('Legacy snapshot restored: incarnation protection unavailable; use this exact CLI for restart and re-upgrade. Source and abandoned data remain pinned.');
      console.log(`Rolled back to OR3 ${nextState.appVersion}. Verify sign-in, chat, and file access.`);
    } else {
      console.log(`Restored ${manifest.backupId}. Verify sign-in, a conversation, and a previously uploaded file.`);
    }
  } catch (error) {
    const action = point ? `Rollback to ${point.appVersion}` : `Restore of ${manifest.backupId}`;
    const original = redact(error instanceof Error ? error.message : String(error), secretValues(loaded.env));
    const phase = loaded.state.incompleteOperation?.phase;
    if (phase === 'history-reset-required') {
      loaded.state.lastError = `Byte-preservation recovery remains stopped/isolated and requires a qualified history-reset runtime: ${original}. Review status and managed recovery; do not start this image manually.`;
      await writeState(loaded.directory, loaded.state);
      throw new Error(loaded.state.lastError, { cause: error });
    }
    if (phase === 'starting-target' || phase === 'starting-previous') {
      loaded.state.lastError = `${action} started the target but did not complete: ${original}. Writes may have been accepted, so the deployment was NOT restored automatically. Keep the operation record and run "npx @or3/cloud recover --dry-run", then "npx @or3/cloud recover --restore --yes" only after confirming loss of post-replacement writes.`;
      await writeState(loaded.directory, loaded.state);
      throw new Error(loaded.state.lastError, { cause: error });
    }
    const targetMayHaveMutated = phase === 'target-mutating' || phase === 'restoring-previous';
    if (targetMayHaveMutated && (loaded.state.incompleteOperation?.previousBackupPath || loaded.state.incompleteOperation?.previousBackupId)) {
      let recoveredMessage: string;
      try {
        const previous = await restorePreMutationSnapshot(loaded.directory, loaded.state, loaded.env);
        recoveredMessage = `${action} failed and the pre-${operation} snapshot ${previous.manifest.backupId} was restored: ${original}`;
        await commitPreMutationRecovery(loaded.directory, loaded.state, recoveredMessage);
      } catch (recoveryError) {
        const recovery = redact(recoveryError instanceof Error ? recoveryError.message : String(recoveryError), secretValues(loaded.env));
        loaded.state.lastError = `${action} failed, and automatic restoration of the pre-${operation} snapshot also failed: ${recovery}. Original ${operation} error: ${original}`;
        await writeState(loaded.directory, loaded.state);
        throw new Error(loaded.state.lastError);
      }
      throw new Error(recoveredMessage!);
    }
    // No target mutation was recorded. A stopped backup snapshot is harmless,
    // but OR3 may be down; return the original deployment to health before
    // removing the no-longer-actionable operation record.
    try {
      if (managedVaultEnabled(loaded.directory, loaded.env)) await assertVaultVolumesExist(loaded.directory, loaded.state);
      await startProject(loaded.directory, loaded.state.mode, loaded.env);
      loaded.state.lastError = `${action} stopped before data replacement: ${original}`;
      await clearPending(loaded.directory, loaded.state);
    } catch (restartError) {
      const restart = redact(restartError instanceof Error ? restartError.message : String(restartError), secretValues(loaded.env));
      loaded.state.lastError = `${action} stopped before data replacement, but the original deployment could not restart: ${restart}. Original ${operation} error: ${original}`;
      await writeState(loaded.directory, loaded.state);
      throw new Error(loaded.state.lastError);
    }
    throw error;
  }
}
