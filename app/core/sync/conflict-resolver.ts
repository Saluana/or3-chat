import { invalidateFirstBindEligibility, assertHistory, type HistoryGuard } from './history-incarnation';
import { MAX_SYNC_PAYLOAD_BYTES } from '~~/shared/sync/sanitize';
import { assertIncomingIdentity, isSyncTable } from '~~/shared/sync/incoming-records';
import { PullUnavailableRecordSchema, SyncChangeSchema, syncJsonByteLength } from '~~/shared/sync/schemas';
import { retainIncomingEvidenceInTx } from './incoming-evidence';
/**
 * @module app/core/sync/conflict-resolver
 *
 * Purpose:
 * Applies incoming remote changes to the local Dexie database using
 * Last-Write-Wins (LWW) conflict resolution with HLC tie-breaking.
 *
 * Behavior:
 * - Higher `clock` value wins unconditionally
 * - Equal clocks are tie-broken by lexicographic HLC comparison
 * - Delete and put operations each have dedicated resolution logic
 * - Tombstones are maintained for deleted records
 * - Conflict hooks are emitted after the transaction completes
 *   (avoids Dexie PrematureCommitError from async hooks inside tx)
 *
 * Constraints:
 * - All changes in a batch are applied in a single Dexie transaction for atomicity
 * - Payloads are normalized via `sync-payload-normalizer` before storage
 * - Record defects commit incoming evidence before the cursor can be acknowledged
 *
 * @see core/sync/hlc for HLC comparison
 * @see core/sync/sync-payload-normalizer for payload normalization
 * @see core/sync/hook-bridge for sync transaction suppression
 */
import type { Or3DB } from '~/db/client';
import type { ChangeStamp, SyncChange, Tombstone, PullUnavailableRecord } from '~~/shared/sync/types';
import type { Transaction } from 'dexie';
import { compareSyncRevision } from '~~/shared/sync/revision';
import { getHookBridge, getLocalOnlyKvNames } from './hook-bridge';
import { observeSyncAction } from './sync-observers';
import { useHooks } from '~/core/hooks/useHooks';
import { nowSec } from '~/db/util';
import { isLocalOnlyKvChange } from '~~/shared/sync/local-only-kv';
import { normalizeSyncPayload, retainedExplorerPost } from './sync-payload-normalizer';

/** Local record with clock and optional HLC */
interface LocalRecord {
    clock?: number;
    hlc?: string;
    op_id?: string;
    deleted?: boolean;
    [key: string]: unknown;
}

function rowRevision(record: LocalRecord) {
    return {
        clock: record.clock ?? 0,
        hlc: record.hlc ?? '',
        opId: record.op_id ?? '',
    };
}

function tombstoneBlocks(stamp: ChangeStamp, tombstone: Tombstone): boolean {
    if (tombstone.clock !== stamp.clock) return tombstone.clock > stamp.clock;
    // A legacy equal-clock tombstone has an ambiguous order. Fail closed until
    // the repair command can prove its originating delete from change_log.
    if (!tombstone.hlc || !tombstone.opId) return true;
    return compareSyncRevision(
        { clock: tombstone.clock, hlc: tombstone.hlc, opId: tombstone.opId },
        stamp
    ) >= 0;
}

/**
 * Purpose:
 * Apply remote SyncChange batches to the local Dexie database using LWW + HLC tie-breaking.
 *
 * Behavior:
 * - Applies changes in a single Dexie transaction for atomicity
 * - Uses `clock` as the primary ordering, then compares `hlc` on ties
 * - Maintains tombstones for deletes to prevent resurrection
 * - Emits conflict hooks after the transaction completes
 *
 * Constraints:
 * - Record defects are quarantined; coverage and storage failures abort the batch
 * - Callers should ensure HookBridge suppression is active for the tx
 */
export class ConflictResolver {
    private db: Or3DB;

    constructor(db: Or3DB, private readonly principalId?: string) {
        this.db = db;
    }

    /**
     * Apply a batch of remote changes
     */
    async applyChanges(changes: SyncChange[], unavailable: PullUnavailableRecord[] = [], signal?: AbortSignal, history?: HistoryGuard): Promise<ApplyResult> {
        const result: ApplyResult = {
            applied: 0,
            skipped: 0,
            conflicts: 0,
        };

        const defective: { change: SyncChange; reason: string }[] = [];
        const normalizedRows = new Map<SyncChange, Record<string, unknown>>();
        changes = changes.filter(change => {
            assertIncomingIdentity(change);
            if (!Number.isSafeInteger(change.serverVersion) || change.serverVersion <= 0) throw new Error('Invalid incoming version');
            let reason = !SyncChangeSchema.safeParse(change).success ? 'invalid_record_envelope' : !isSyncTable(change.tableName) ? 'unknown_table' : null;
            if (!reason && change.op === 'put') {
                if (!change.payload || typeof change.payload !== 'object' || Array.isArray(change.payload)) reason = 'invalid_payload';
                else if (syncJsonByteLength(change.payload) > MAX_SYNC_PAYLOAD_BYTES) reason = 'oversized_payload';
                if (!reason) {
                    const normalized = normalizeSyncPayload(change.tableName, change.pk, change.payload, change.stamp);
                    if (normalized.isValid) normalizedRows.set(change, normalized.payload);
                    else reason = 'invalid_local_payload';
                }
            }
            if (!reason) return true;
            defective.push({ change, reason });
            result.skipped++;
            return false;
        });
        unavailable = unavailable.map(marker => PullUnavailableRecordSchema.parse(marker));
        if (changes.length === 0 && defective.length === 0 && unavailable.length === 0) return result;

        // Collect unique table names for the transaction
        const tableNames = Array.from(new Set([...changes, ...defective.map(({ change }) => change), ...unavailable]
            .map(c => c.tableName).filter(isSyncTable)));
        const tables = [...tableNames, 'tombstones', 'sync_state', ...(defective.length || unavailable.length ? ['sync_quarantine', 'pending_ops'] : [])];

        // Collect conflicts to emit hooks AFTER transaction completes
        // (calling async hooks inside transaction causes PrematureCommitError)
        const conflicts: Array<{
            tableName: string;
            pk: string;
            local: LocalRecord | undefined;
            remote: unknown;
            winner: 'local' | 'remote';
        }> = [];

        // Apply in a single transaction for atomicity and performance
        await this.db.transaction('rw', tables, async (tx) => {
            if (history) await assertHistory(tx, history);
            await invalidateFirstBindEligibility(tx);
            // Mark this specific transaction as a sync transaction
            getHookBridge(this.db).markSyncTransaction(tx);

            for (const { change, reason } of defective) {
                await retainIncomingEvidenceInTx(tx, { ...change, source: 'incoming_pull', principalId: this.principalId,
                    reference: change.serverVersion, reason, record: change });
            }
            for (const marker of unavailable) {
                await retainIncomingEvidenceInTx(tx, { ...marker, source: 'incoming_pull', principalId: this.principalId,
                    reference: marker.serverVersion, record: marker });
                result.skipped++;
            }

            const localOnlyKv = getLocalOnlyKvNames();
            const tombstones = tx.table('tombstones');
            let start = 0;
            while (start < changes.length) {
                const { tableName, op } = changes[start]!;
                const table = tx.table(tableName);
                // Apply contiguous independent records together. A repeated key
                // starts a new read after the prior writes and Dexie hooks finish.
                const keys = new Set<string>();
                let end = start;
                while (end < changes.length) {
                    const change = changes[end]!;
                    if (change.tableName !== tableName || change.op !== op || keys.has(change.pk)) break;
                    keys.add(change.pk);
                    end++;
                }
                const pks = [...keys];
                const tombstoneIds = pks.map(pk => `${tableName}:${pk}`);
                const [localRows, localTombstones] = await Promise.all([
                    table.bulkGet(pks),
                    tombstones.bulkGet(tombstoneIds),
                ]);
                const puts: Record<string, unknown>[] = [];
                const revived: string[] = [];
                for (let index = start; index < end; index++) {
                    const change = changes[index]!;
                    const local = localRows[index - start] as LocalRecord | undefined;
                    const tombstone = localTombstones[index - start] as Tombstone | undefined;
                    if (isLocalOnlyKvChange(tableName, change.pk, change.payload, localOnlyKv)
                        || isLocalOnlyKvChange(tableName, change.pk, local, localOnlyKv)) {
                        result.skipped++;
                        continue;
                    }
                    const outcome = op === 'delete'
                        ? await this.applyDeleteWithLocal(tx, change, local, tombstone, conflicts)
                        : this.resolvePut(change, local, tombstone, conflicts);
                    if (outcome.applied) result.applied++;
                    if (outcome.skipped) result.skipped++;
                    if (outcome.isConflict) result.conflicts++;
                    if (op === 'put' && outcome.applied) {
                        const row = normalizedRows.get(change)!;
                        // ref_count is local derived state, never provider authority.
                        if (tableName === 'file_meta') {
                            const count = local?.ref_count;
                            row.ref_count = typeof count === 'number' && Number.isSafeInteger(count) && count >= 0 ? count : 0;
                        }
                        puts.push(row);
                        if (tombstone) revived.push(tombstoneIds[index - start]!);
                    }
                }
                if (puts.length) await table.bulkPut(puts);
                if (revived.length) await tombstones.bulkDelete(revived);
                start = end;
            }
        });

        // Emit conflict hooks AFTER transaction completes
        for (const conflict of conflicts) {
            if (signal?.aborted) break;
            await observeSyncAction(useHooks(), 'sync.conflict:action:detected', conflict);
        }

        return result;
    }

    /**
     * Apply a delete operation with pre-fetched local state
     */
    private async applyDeleteWithLocal(
        tx: Transaction,
        change: SyncChange,
        local: LocalRecord | undefined,
        existingTombstone: Tombstone | undefined,
        conflicts: Array<{ tableName: string; pk: string; local: LocalRecord | undefined; remote: unknown; winner: 'local' | 'remote' }>
    ): Promise<ChangeResult> {
        const { tableName, pk, stamp } = change;
        const table = tx.table(tableName);
        const retained = retainedExplorerPost(tableName, pk, change.payload, stamp);

        if (!local) {
            if (retained) await table.put(retained);
            await this.writeTombstone(tx, tableName, pk, stamp, change.serverVersion, existingTombstone);
            return { applied: !!retained, skipped: !retained, isConflict: false };
        }

        if (local.deleted) {
            if (compareSyncRevision(stamp, rowRevision(local)) > 0) {
                const remotePayload = change.payload as { deleted_at?: number } | undefined;
                await table.update(pk, { ...retained, clock: stamp.clock, hlc: stamp.hlc, op_id: stamp.opId,
                    deleted_at: remotePayload?.deleted_at ?? local.deleted_at ?? nowSec() });
            }
            await this.writeTombstone(tx, tableName, pk, stamp, change.serverVersion, existingTombstone);
            // Already deleted
            return { applied: false, skipped: true, isConflict: false };
        }

        // Check if remote delete wins
        const localClock = local.clock ?? 0;
        const comparison = compareSyncRevision(stamp, rowRevision(local));

        if (stamp.clock > localClock) {
            // Remote wins
            const remotePayload = change.payload as { deleted_at?: number } | undefined;
            const deletedAt = remotePayload?.deleted_at ?? nowSec();

            await table.update(pk, {
                ...retained,
                deleted: true,
                deleted_at: deletedAt,
                clock: stamp.clock,
                hlc: stamp.hlc,
                op_id: stamp.opId,
            });
            await this.writeTombstone(tx, tableName, pk, stamp, change.serverVersion, existingTombstone);
            return { applied: true, skipped: false, isConflict: false };
        } else if (stamp.clock === localClock) {
            if (comparison > 0) {
                const remotePayload = change.payload as { deleted_at?: number } | undefined;
                const deletedAt = remotePayload?.deleted_at ?? nowSec();

                await table.update(pk, {
                    ...retained,
                    deleted: true,
                    deleted_at: deletedAt,
                    clock: stamp.clock,
                    hlc: stamp.hlc,
                    op_id: stamp.opId,
                });
                await this.writeTombstone(tx, tableName, pk, stamp, change.serverVersion, existingTombstone);
                if (import.meta.dev) {
                    console.debug('[sync] conflict delete tie -> remote', {
                        tableName,
                        pk,
                        localClock,
                        remoteClock: stamp.clock,
                        localHlc: local.hlc ?? '',
                        remoteHlc: stamp.hlc,
                    });
                }
                // Queue conflict for hook emission after transaction
                conflicts.push({ tableName, pk, local, remote: { deleted: true }, winner: 'remote' });
                return { applied: true, skipped: false, isConflict: true, winner: 'remote' };
            }
            if (comparison === 0) {
                // Exact duplicate delivery, not a conflict.
                return { applied: false, skipped: true, isConflict: false };
            }
            // Queue conflict for hook emission after transaction
            if (import.meta.dev) {
                console.debug('[sync] conflict delete tie -> local', {
                    tableName,
                    pk,
                    localClock,
                    remoteClock: stamp.clock,
                    localHlc: local.hlc ?? '',
                    remoteHlc: stamp.hlc,
                });
            }
            conflicts.push({ tableName, pk, local, remote: { deleted: true }, winner: 'local' });
            return { applied: false, skipped: true, isConflict: true, winner: 'local' };
        }

        // Local wins (local clock higher)
        return { applied: false, skipped: true, isConflict: false };
    }

    private resolvePut(
        change: SyncChange,
        local: LocalRecord | undefined,
        tombstone: Tombstone | undefined,
        conflicts: Array<{ tableName: string; pk: string; local: LocalRecord | undefined; remote: unknown; winner: 'local' | 'remote' }>
    ): ChangeResult {
        const { tableName, pk, payload, stamp } = change;
        if (tombstone && tombstoneBlocks(stamp, tombstone)) {
            return { applied: false, skipped: true, isConflict: false };
        }
        if (!local) return { applied: true, skipped: false, isConflict: false };
        const revision = rowRevision(local);
        const comparison = compareSyncRevision(stamp, revision);
        const applied = comparison > 0;
        if (stamp.clock === revision.clock && comparison !== 0) {
            const winner = applied ? 'remote' : 'local';
            if (import.meta.dev) {
                console.debug(`[sync] conflict put tie -> ${winner}`, {
                    tableName, pk, localClock: revision.clock, remoteClock: stamp.clock,
                    localHlc: revision.hlc, remoteHlc: stamp.hlc,
                });
            }
            conflicts.push({ tableName, pk, local, remote: payload, winner });
            return { applied, skipped: !applied, isConflict: true, winner };
        }
        return { applied, skipped: !applied, isConflict: false };
    }

    private async writeTombstone(
        tx: Transaction,
        tableName: string,
        pk: string,
        stamp: ChangeStamp,
        serverVersion: number,
        existing: Tombstone | undefined
    ): Promise<void> {
        const id = `${tableName}:${pk}`;

        if (existing && tombstoneBlocks(stamp, existing)) {
            return;
        }

        const tombstone: Tombstone = {
            id,
            tableName,
            pk,
            deletedAt: nowSec(),
            clock: stamp.clock,
            hlc: stamp.hlc,
            opId: stamp.opId,
            serverVersion,
            syncedAt: nowSec(),
        };
        await tx.table('tombstones').put(tombstone);
    }
}

/**
 * Purpose:
 * Summary of a batch apply operation.
 */
export interface ApplyResult {
    applied: number;
    skipped: number;
    conflicts: number;
}

/**
 * Purpose:
 * Per-change apply result used internally and for diagnostics.
 */
export interface ChangeResult {
    applied: boolean;
    skipped: boolean;
    isConflict: boolean;
    winner?: 'local' | 'remote';
}
