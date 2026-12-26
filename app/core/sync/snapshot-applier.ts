import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex } from '@noble/hashes/utils.js';
import { readHistory, assertHistory, sameHistory, invalidateFirstBindEligibility, type HistoryGuard } from './history-incarnation';
import { holdHistoryInTx } from './sync-quarantine';
import { clearRecentOpIds } from './recent-op-cache';
import { MAX_SYNC_PAYLOAD_BYTES } from '~~/shared/sync/sanitize';
import { explorerIdentity } from '~~/shared/explorer/sync-contract';
import { assertIncomingIdentity, isSyncTable } from '~~/shared/sync/incoming-records';
import { retainIncomingEvidenceInTx } from './incoming-evidence';
import { compareSyncTuple, syncJsonByteLength, SnapshotItemSchema, SnapshotResponseSchema, SnapshotUnavailableRecordSchema } from '~~/shared/sync/schemas';
import { getSyncStateId } from './cursor-manager';
import { createRuntimeUuid } from '~~/shared/runtime-id';
import type { Transaction } from 'dexie';
import type { Or3DB, SnapshotStageRow, StagedUnavailableRecord } from '~/db/client';
import type { Message } from '~/db/schema';
import type { PendingOp, SnapshotItem, SnapshotResponse, SyncScope, SyncState } from '~~/shared/sync/types';
import { isLocalOnlyKvChange } from '~~/shared/sync/local-only-kv';
import { compareSyncRevision } from '~~/shared/sync/revision';
import { SYNCED_TABLES, getHookBridge, getLocalOnlyKvNames } from './hook-bridge';
import { normalizeSyncPayload, retainedExplorerPost } from './sync-payload-normalizer';
import { QUARANTINE_SUPPORT_TABLES, archiveUnattributedOp, collectReplayableOps, pruneResolvedQuarantineBestEffort } from './sync-quarantine';

const STAGE_BATCH_SIZE = 300;

const ACTIVE_STAGE = '__active__';
interface SnapshotReceipt {
    version: 1;
    binding: string;
    scopeId: string;
    owner: string;
    history: HistoryGuard;
    initialCursor: number;
    startedAt: number;
    expiresAt: number;
    pages: number;
    totalPulled: number;
    totalRecords?: number;
    snapshotId: string;
    highWatermark: number;
    historyIncarnation: string | undefined;
    previousKey: string[] | null;
    previousLogicalKey: string | null;
    sequence: number;
    tableNames: string[];
    unavailableKeys: string[];
    lastPageToken: string | undefined;
    nextPageToken: string | null;
    seenTokenDigests: string[];
}

type StageSentinel = SnapshotStageRow & { receipt?: SnapshotReceipt };
type SnapshotTailRow = SyncState & { snapshotGeneration: string; snapshotBinding: string; downloadedRecords: number; totalRecords?: number };
const snapshotTailId = (scope: SyncScope) => JSON.stringify(['snapshot-tail-v1', getSyncStateId(scope)]);

export function readSnapshotTail(db: Or3DB, scope: SyncScope): Promise<SnapshotTailRow | undefined> {
    return db.sync_state.get(snapshotTailId(scope)) as Promise<SnapshotTailRow | undefined>;
}

export async function clearSnapshotTail(db: Or3DB, scope: SyncScope, expected: SnapshotTailRow,
    isCurrent: () => boolean): Promise<void> {
    await db.transaction('rw', db.sync_state, async () => {
        const tail = await readSnapshotTail(db, scope);
        if (isCurrent() && tail?.snapshotGeneration === expected.snapshotGeneration &&
            tail.historyIncarnation === expected.historyIncarnation) {
            await db.sync_state.delete(snapshotTailId(scope));
        }
    });
}

export async function readSnapshotBootstrapProgress(db: Or3DB, scope: SyncScope): Promise<{
    phase: 'downloading' | 'catching-up'; downloadedRecords: number; totalRecords?: number;
} | null> {
    if (!scope.principalId) return null;
    return db.transaction('r', [db.snapshot_staging, db.sync_state], async () => {
        const active = await db.snapshot_staging.get(ACTIVE_STAGE) as StageSentinel | undefined;
        if (active?.receipt?.version === 1 && active.receipt.scopeId === getSyncStateId(scope)) {
            const { totalPulled, totalRecords, nextPageToken } = active.receipt;
            const total = validateSnapshotTotal(totalRecords, totalPulled, nextPageToken);
            return { phase: 'downloading', downloadedRecords: totalPulled, ...(total === undefined ? {} : { totalRecords: total }) };
        }
        const tail = await readSnapshotTail(db, scope);
        const total = tail ? validateSnapshotTotal(tail.totalRecords, tail.downloadedRecords, null) : undefined;
        return tail ? { phase: 'catching-up', downloadedRecords: tail.downloadedRecords,
            ...(total === undefined ? {} : { totalRecords: total }) } : null;
    });
}

function validateSnapshotTotal(total: number | undefined, received: number, nextToken: string | null): number | undefined {
    if (total === undefined || !Number.isSafeInteger(total)) return undefined;
    // An unfinished page cannot exhaust the count. A final page must match it exactly.
    return (nextToken === null ? total === received : total > received) ? total : undefined;
}

function validReceipt(receipt: SnapshotReceipt | undefined, scopeId: string, binding: string,
    history: HistoryGuard, initialCursor: number, now: number): receipt is SnapshotReceipt {
    return receipt?.version === 1 && receipt.binding === binding && receipt.scopeId === scopeId &&
        typeof receipt.owner === 'string' && receipt.initialCursor === initialCursor && Boolean(receipt.history) && sameHistory(receipt.history, history) &&
        Number.isSafeInteger(receipt.startedAt) && Number.isSafeInteger(receipt.expiresAt) &&
        receipt.startedAt <= now && receipt.expiresAt > now && receipt.expiresAt > receipt.startedAt &&
        Number.isSafeInteger(receipt.pages) && receipt.pages > 0 &&
        Number.isSafeInteger(receipt.totalPulled) && receipt.totalPulled >= 0 &&
        Number.isSafeInteger(receipt.sequence) && receipt.sequence >= 0 && receipt.sequence <= receipt.totalPulled &&
        Number.isSafeInteger(receipt.highWatermark) && receipt.highWatermark >= 0 &&
        typeof receipt.snapshotId === 'string' && receipt.snapshotId.length > 0 &&
        typeof receipt.historyIncarnation === 'string' &&
        (receipt.previousKey === null || (Array.isArray(receipt.previousKey) && receipt.previousKey.length === 3 &&
            receipt.previousKey.every(key => typeof key === 'string'))) &&
        (receipt.previousLogicalKey === null || typeof receipt.previousLogicalKey === 'string') &&
        (receipt.lastPageToken === undefined || typeof receipt.lastPageToken === 'string') &&
        (receipt.nextPageToken === null || typeof receipt.nextPageToken === 'string') &&
        Array.isArray(receipt.tableNames) && receipt.tableNames.every(isSyncTable) &&
        Array.isArray(receipt.unavailableKeys) && receipt.unavailableKeys.every(key => typeof key === 'string') &&
        Array.isArray(receipt.seenTokenDigests) && receipt.seenTokenDigests.every(key => typeof key === 'string' && key.length === 64) &&
        // A one-page chain has no provider token with which to reauthorize its completed copy.
        (receipt.nextPageToken !== null || Boolean(receipt.lastPageToken));
}

/** Cancellation by the owner is distinct from a dropped IDB transaction. */
export class SnapshotCancelledError extends Error {
    constructor() { super('Snapshot apply was cancelled'); this.name = 'AbortError'; }
}

function abortSnapshotApply(): never {
    throw new SnapshotCancelledError();
}

function revisionOf(value: unknown): { clock: number; hlc: string; opId: string } | null {
    if (!value || typeof value !== 'object') return null;
    const row = value as { clock?: number; hlc?: string; op_id?: string; opId?: string };
    return {
        clock: row.clock ?? 0,
        hlc: row.hlc ?? '',
        opId: row.op_id ?? row.opId ?? '',
    };
}

function isLocalOnlyKv(item: SnapshotItem | StagedUnavailableRecord, names: Set<string>): boolean {
    if (item.tableName !== 'kv') return false;
    const payload = item.kind === 'row' ? item.payload :
        item.kind === 'unavailable' ? (item.record as { payload?: unknown } | undefined)?.payload : undefined;
    return isLocalOnlyKvChange(item.tableName, item.pk, payload, names);
}

export async function applyPendingOp(
    tx: Transaction,
    op: PendingOp,
    preservedFileRefCount?: number
): Promise<void> {
    const table = tx.table(op.tableName);
    const tombstoneTable = tx.table('tombstones');
    const tombstoneId = `${op.tableName}:${op.pk}`;
    const [local, tombstone] = await Promise.all([
        table.get(op.pk) as Promise<unknown>,
        tombstoneTable.get(tombstoneId) as Promise<unknown>,
    ]);
    const localRevision = revisionOf(local);
    const tombstoneRevision = revisionOf(tombstone);
    if (localRevision && compareSyncRevision(op.stamp, localRevision) <= 0) return;
    // Legacy equal-clock tombstones have no deterministic tie break.
    if (
        tombstoneRevision?.clock === op.stamp.clock &&
        (!tombstoneRevision.hlc || !tombstoneRevision.opId)
    ) return;
    if (tombstoneRevision && compareSyncRevision(op.stamp, tombstoneRevision) <= 0) return;

    if (op.operation === 'put') {
        if (!op.payload || typeof op.payload !== 'object' || Array.isArray(op.payload)) {
            throw new Error(`Pending payload is invalid for ${op.tableName}:${op.pk}`);
        }
        const normalized = normalizeSyncPayload(op.tableName, op.pk, op.payload, op.stamp);
        if (!normalized.isValid) {
            throw new Error(`Pending payload failed validation for ${op.tableName}:${op.pk}: ${normalized.errors?.join('; ')}`);
        }
        const localRefCount = (local as { ref_count?: unknown } | null)?.ref_count;
        const localPayload = op.tableName === 'file_meta'
            ? {
                ...normalized.payload,
                ref_count: typeof preservedFileRefCount === 'number'
                    ? preservedFileRefCount
                    : typeof localRefCount === 'number' && Number.isSafeInteger(localRefCount) && localRefCount >= 0
                        ? localRefCount : 0,
            }
            : normalized.payload;
        await table.put(localPayload);
        if (tombstone) await tombstoneTable.delete(tombstoneId);
        return;
    }

    const payload = op.payload && typeof op.payload === 'object' && !Array.isArray(op.payload)
        ? op.payload as { deleted_at?: unknown }
        : null;
    const deletedAt = typeof payload?.deleted_at === 'number' ? payload.deleted_at : Math.floor(Date.now() / 1000);
    const retained = retainedExplorerPost(op.tableName, op.pk, op.payload, op.stamp)
        ?? retainedExplorerPost(op.tableName, op.pk, local, op.stamp);
    if (retained) await table.put({ ...retained, deleted_at: deletedAt });
    else await table.delete(op.pk);
    await tombstoneTable.put({
        id: tombstoneId,
        tableName: op.tableName,
        pk: op.pk,
        deletedAt,
        clock: op.stamp.clock,
        hlc: op.stamp.hlc,
        opId: op.stamp.opId,
    });
}

/** Persists bounded pages before an atomic install. No target row changes during staging. */
export class SnapshotStager {
    private generation = createRuntimeUuid();
    private readonly owner = createRuntimeUuid();
    private receipt?: SnapshotReceipt;
    private initialCursor = 0;
    private durable?: { binding: string; startedAt: number; expiresAt: number };
    private readonly tableNames = new Set<string>();
    private readonly localOnlyKv = getLocalOnlyKvNames();
    private snapshotId: string | null = null;
    private highWatermark = 0;
    private previousKey: string[] | null = null;
    private previousLogicalKey: string | null = null;
    private sequence = 0;
    private readonly unavailableKeys = new Set<string>();
    private complete = false;
    private historyIncarnation: string | undefined;
    private expectedHistory: HistoryGuard | undefined;

    constructor(
        private readonly db: Or3DB,
        private readonly scope: SyncScope,
        private readonly requestedTables: string[] = []
    ) {}

    async start(options?: { binding: string; startedAt: number; expiresAt: number; isCurrent: () => boolean }): Promise<void> {
        this.durable = options;
        // Claims change the owner, not the generation referenced by the rows.
        // Every subsequent append, install and discard compares with this claim.
        await this.db.transaction('rw', [this.db.snapshot_staging, this.db.sync_state], async () => {
            if (options && !options.isCurrent()) abortSnapshotApply();
            this.expectedHistory = await readHistory(this.db);
            const scopeId = getSyncStateId(this.scope);
            this.initialCursor = (await this.db.sync_state.get(scopeId))?.cursor ?? 0;
            const active = await this.db.snapshot_staging.get(ACTIVE_STAGE) as StageSentinel | undefined;
            const previous = active?.receipt;
            if (options && active && validReceipt(previous, scopeId, options.binding, this.expectedHistory, this.initialCursor, Date.now())) {
                // Read index keys, not payloads. A durable receipt cannot cover
                // a missing middle row or an extra row from a corrupt prefix.
                const keys = await this.db.snapshot_staging.where('[generation+sequence]')
                    .between([active.generation, 0], [active.generation, Number.MAX_SAFE_INTEGER]).primaryKeys();
                if (keys.length === previous.sequence && keys.every((id, index) => id === `${active.generation}:${index}`)) {
                    if (!options.isCurrent()) abortSnapshotApply();
                    const receipt = { ...previous, owner: this.owner };
                    const sentinel: StageSentinel = { ...active, receipt };
                    await this.db.snapshot_staging.put(sentinel);
                    this.generation = active.generation;
                    this.receipt = receipt;
                    this.snapshotId = receipt.snapshotId;
                    this.highWatermark = receipt.highWatermark;
                    this.historyIncarnation = receipt.historyIncarnation;
                    this.previousKey = receipt.previousKey;
                    this.previousLogicalKey = receipt.previousLogicalKey;
                    this.sequence = receipt.sequence;
                    this.complete = receipt.nextPageToken === null;
                    for (const table of receipt.tableNames) this.tableNames.add(table);
                    for (const key of receipt.unavailableKeys) this.unavailableKeys.add(key);
                    return;
                }
            }
            if (options && !options.isCurrent()) abortSnapshotApply();
            await this.db.snapshot_staging.clear();
            await this.db.snapshot_staging.put({ id: ACTIVE_STAGE, generation: this.generation, sequence: -1, item: null });
        });
    }

    getReceipt(): Readonly<SnapshotReceipt> | undefined { return this.receipt; }
    getGeneration(): string { return this.generation; }

    private owns(active: StageSentinel | undefined): boolean {
        return active?.generation === this.generation &&
            (this.receipt
                ? active.receipt?.owner === this.owner && active.receipt.pages === this.receipt.pages &&
                    active.receipt.sequence === this.receipt.sequence && active.receipt.nextPageToken === this.receipt.nextPageToken
                : active.receipt === undefined);
    }

    async appendPage(page: SnapshotResponse, requestToken?: string, shouldContinue = () => true): Promise<void> {
        if (this.complete) throw new Error('Snapshot chain ended before the supplied final page');
        if (page.workspaceId !== this.scope.workspaceId) {
            throw new Error('Snapshot workspace does not match the requested scope');
        }
        if (this.snapshotId !== null && page.historyIncarnation !== this.historyIncarnation) {
            throw new Error('Snapshot history incarnation changed');
        }
        if (this.snapshotId !== null && (page.snapshotId !== this.snapshotId || page.highWatermark !== this.highWatermark)) {
            throw new Error('Snapshot page identity or high-watermark changed');
        }

        // Validate provider lanes before merging; sorting must not hide a broken seek.
        for (const lane of [page.items, page.unavailable ?? []]) {
            let previous: string[] | null = null;
            for (const entry of lane) {
                assertIncomingIdentity(entry);
                const key = [entry.tableName, entry.pk, 'kind' in entry ? entry.kind : entry.originalKind];
                if (previous && compareSyncTuple(key, previous) <= 0) throw new Error('Snapshot items are duplicated or out of order');
                previous = key;
            }
        }
        const entries: (SnapshotItem | StagedUnavailableRecord)[] = page.items.map(item => {
            let reason = !SnapshotItemSchema.safeParse(item).success ? 'invalid_record_envelope' : !isSyncTable(item.tableName) ? 'unknown_table' : null;
            if (!reason && item.kind === 'row' && syncJsonByteLength(item.payload) > MAX_SYNC_PAYLOAD_BYTES) reason = 'oversized_payload';
            if (!reason && item.kind === 'row' && !normalizeSyncPayload(item.tableName, item.pk, item.payload, item.revision).isValid) reason = 'invalid_local_payload';
            if (!reason) return item;
            const marker = SnapshotUnavailableRecordSchema.parse({ tableName: item.tableName, pk: item.pk,
                originalKind: item.kind, snapshotId: page.snapshotId, highWatermark: page.highWatermark,
                evidenceRef: 'client-discovered', reason });
            return { ...marker, kind: 'unavailable' as const, record: item };
        });
        for (const raw of page.unavailable ?? []) {
            const marker = SnapshotUnavailableRecordSchema.parse(raw);
            if (marker.snapshotId !== page.snapshotId || marker.highWatermark !== page.highWatermark) throw new Error('Unavailable snapshot identity changed');
            entries.push({ ...marker, kind: 'unavailable' });
        }
        const keyOf = (item: SnapshotItem | StagedUnavailableRecord) => [item.tableName, item.pk, item.kind === 'unavailable' ? item.originalKind : item.kind];
        entries.sort((a, b) => compareSyncTuple(keyOf(a), keyOf(b)));
        SnapshotResponseSchema.parse({ ...page, items: entries.filter(item => item.kind !== 'unavailable'),
            unavailable: entries.filter(item => item.kind === 'unavailable') });

        const rows: SnapshotStageRow[] = [];
        let previousKey = this.previousKey;
        let previousLogicalKey = this.previousLogicalKey;
        let sequence = this.sequence;
        for (const item of entries) {
            const logicalKey = JSON.stringify([item.tableName, item.pk]);
            const key = keyOf(item);
            if (logicalKey === previousLogicalKey) throw new Error('Snapshot contains duplicate or contradictory entries for one record');
            if (previousKey !== null && compareSyncTuple(key, previousKey) <= 0) throw new Error('Snapshot items are duplicated or out of order');
            previousKey = key;
            previousLogicalKey = logicalKey;
            if (isLocalOnlyKv(item, this.localOnlyKv)) continue;
            rows.push({ id: `${this.generation}:${sequence}`, generation: this.generation, sequence: sequence++, item });
        }
        const tableNames = new Set(this.tableNames);
        const unavailableKeys = new Set(this.unavailableKeys);
        for (const item of entries) {
            if (isSyncTable(item.tableName)) tableNames.add(item.tableName);
            if (item.kind === 'unavailable') unavailableKeys.add(JSON.stringify([item.tableName, item.pk]));
        }
        const previous = this.receipt;
        let receipt: SnapshotReceipt | undefined;
        if (this.durable && this.expectedHistory) {
            if ((previous?.nextPageToken ?? undefined) !== requestToken) throw new Error('Unexpected snapshot page token');
            const seenTokenDigests = previous?.seenTokenDigests ?? [];
            const tokenDigest = page.nextPageToken === null ? null : bytesToHex(sha256(new TextEncoder().encode(page.nextPageToken)));
            if (tokenDigest !== null && seenTokenDigests.includes(tokenDigest)) {
                throw new Error('Snapshot pagination token repeated before completion');
            }
            const totalPulled = (previous?.totalPulled ?? 0) + entries.length;
            // Negotiate the hint on page one. A changed hint drops determinate
            // progress for the rest of this capture, without changing sync itself.
            const advertised = previous
                ? (page.totalRecords === undefined || page.totalRecords === previous.totalRecords ? previous.totalRecords : undefined)
                : page.totalRecords;
            const totalRecords = validateSnapshotTotal(advertised, totalPulled, page.nextPageToken);
            receipt = {
                version: 1, owner: this.owner, binding: this.durable.binding, scopeId: getSyncStateId(this.scope),
                history: this.expectedHistory, initialCursor: this.initialCursor,
                startedAt: previous?.startedAt ?? this.durable.startedAt,
                expiresAt: previous?.expiresAt ?? this.durable.expiresAt,
                pages: (previous?.pages ?? 0) + 1, totalPulled, ...(totalRecords === undefined ? {} : { totalRecords }),
                snapshotId: page.snapshotId, highWatermark: page.highWatermark, historyIncarnation: page.historyIncarnation,
                previousKey, previousLogicalKey, sequence,
                tableNames: [...tableNames], unavailableKeys: [...unavailableKeys],
                lastPageToken: requestToken, nextPageToken: page.nextPageToken,
                seenTokenDigests: tokenDigest === null ? seenTokenDigests : [...seenTokenDigests, tokenDigest],
            };
        }
        await this.db.transaction('rw', [this.db.snapshot_staging, this.db.sync_state], async () => {
            if (!shouldContinue() || !this.owns(await this.db.snapshot_staging.get(ACTIVE_STAGE))) abortSnapshotApply();
            if (receipt) await assertHistory(this.db, receipt.history);
            if (rows.length) await this.db.snapshot_staging.bulkPut(rows);
            if (receipt) {
                const sentinel: StageSentinel = { id: ACTIVE_STAGE, generation: this.generation, sequence: -1, item: null, receipt };
                await this.db.snapshot_staging.put(sentinel);
            }
            if (!shouldContinue()) abortSnapshotApply();
        });
        // Update local state only after the rows and receipt commit together.
        this.snapshotId = page.snapshotId;
        this.highWatermark = page.highWatermark;
        this.historyIncarnation = page.historyIncarnation;
        this.receipt = receipt;
        this.previousKey = previousKey;
        this.previousLogicalKey = previousLogicalKey;
        this.sequence = sequence;
        for (const table of tableNames) this.tableNames.add(table);
        for (const key of unavailableKeys) this.unavailableKeys.add(key);
        this.complete = page.nextPageToken === null;
    }

    async apply(
        deviceId: string,
        shouldContinue: () => boolean = () => true,
        replacementTables: string[] = []
    ): Promise<number> {
        if (!this.complete || this.snapshotId === null) {
            throw new Error('Snapshot chain is incomplete');
        }
        const crossHistory = this.historyIncarnation !== undefined &&
            (this.expectedHistory?.phase !== 'ready' || this.expectedHistory.historyIncarnation !== this.historyIncarnation);
        const firstBind = crossHistory && this.expectedHistory?.historyIncarnation === null && this.expectedHistory.firstBindEligible === true;
        const holdHistory = crossHistory && !firstBind;
        if (crossHistory) replacementTables = [...SYNCED_TABLES];
        replacementTables = replacementTables.filter(isSyncTable);
        const tableNames = [...new Set([
            ...this.requestedTables,
            ...this.tableNames,
            ...replacementTables,
        ].filter(isSyncTable))];
        const transactionTables = [
            ...tableNames.map((name) => this.db.table(name)),
            // Foreground rows need a live parent check when restored below.
            ...(tableNames.includes('messages') ? [this.db.threads] : []),
            this.db.sync_state,
            ...(crossHistory ? [this.db.file_transfers] : []),
            this.db.snapshot_staging,
            ...QUARANTINE_SUPPORT_TABLES.map((name) => this.db.table(name)),
        ];
        const localOnlyKv = getLocalOnlyKvNames();

        await this.db.transaction('rw', transactionTables, async (tx) => {
            getHookBridge(this.db).markSyncTransaction(tx);
            if (!shouldContinue()) abortSnapshotApply();
            const active = await tx.table('snapshot_staging').get(ACTIVE_STAGE) as StageSentinel | undefined;
            if (!this.owns(active)) abortSnapshotApply();
            if (this.receipt) {
                const current = await tx.table('sync_state').get(getSyncStateId(this.scope)) as SyncState | undefined;
                if ((current?.cursor ?? 0) !== this.receipt.initialCursor) abortSnapshotApply();
                const stagedCount = await tx.table('snapshot_staging').where('[generation+sequence]')
                    .between([this.generation, 0], [this.generation, Number.MAX_SAFE_INTEGER]).count();
                if (stagedCount !== this.sequence) throw new Error('Snapshot staging rows are incomplete');
            }

            if (this.historyIncarnation !== undefined) {
                if (!this.expectedHistory) abortSnapshotApply();
                await assertHistory(tx, this.expectedHistory);
                if (firstBind) {
                    const incarnation = this.historyIncarnation;
                    // Proven local-only birth may adopt its first server view.
                    // Commit first: a failed install must leave local writers unbound.
                    tx.on('complete', () => {
                        if (this.db.syncHistoryAtOpen === null) this.db.syncHistoryAtOpen = incarnation;
                    });
                }
                if (this.expectedHistory.resetTarget && this.expectedHistory.resetTarget !== this.historyIncarnation) abortSnapshotApply();
                if (holdHistory) await holdHistoryInTx(tx, this.scope, this.expectedHistory.historyIncarnation ?? 'unknown');
            }
            const preserved: { tableName: string; pk: string; row: unknown; tombstone: unknown }[] = [];
            let evidenceSequence = 0;
            // Staging records every unavailable identity before the page is acknowledged.
            // A healthy snapshot needs only the install pass over its payloads.
            while (this.unavailableKeys.size && evidenceSequence < this.sequence) {
                const batch = await tx.table('snapshot_staging').where('[generation+sequence]')
                    .between([this.generation, evidenceSequence], [this.generation, Number.MAX_SAFE_INTEGER])
                    .limit(STAGE_BATCH_SIZE).toArray() as SnapshotStageRow[];
                if (!batch.length) throw new Error('Snapshot staging rows are incomplete');
                for (const row of batch) {
                    evidenceSequence = row.sequence + 1;
                    const item = row.item;
                    if (item?.kind !== 'unavailable') continue;
                    await retainIncomingEvidenceInTx(tx, { ...item, source: 'incoming_snapshot', principalId: this.scope.principalId,
                        historyIncarnation: this.historyIncarnation, reference: item.snapshotId, record: item.record ?? item });
                    // Evidence is deduplicated across retries. Its archived local
                    // copy may predate edits/deletes made before this installation.
                    if (holdHistory || !isSyncTable(item.tableName)) continue;
                    const intents = await tx.table<PendingOp>('pending_ops').where('[tableName+pk]')
                        .equals([item.tableName, item.pk]).toArray();
                    if (intents.some(op => op.accountId !== this.scope.principalId)) continue;
                    if (firstBind && !intents.length) continue;
                    const local = await tx.table<{ user_id?: string }>(item.tableName).get(item.pk);
                    if (item.tableName === 'notifications' && local?.user_id !== this.scope.principalId) continue;
                    preserved.push({ tableName: item.tableName, pk: item.pk, row: local,
                        tombstone: await tx.table('tombstones').get(`${item.tableName}:${item.pk}`) });
                }
            }

            // Read the outbox inside this transaction. Writes made while pages
            // were fetched are included, and the cursor cannot commit before
            // the matching local intent is restored. Permanently failed work is
            // restored too: replacing the table would otherwise erase the only
            // copy of that content. Corrupt operations are quarantined and
            // rebuilt from the still-present local rows before anything is cleared.
            const unattributed: PendingOp[] = [];
            const pendingOps = holdHistory ? [] : await collectReplayableOps(
                tx,
                (tableName, pk) => tableNames.includes(tableName) && !this.unavailableKeys.has(JSON.stringify([tableName, pk])),
                deviceId,
                this.scope.principalId,
                unattributed
            );
            // A partial bootstrap only overwrites individual incoming keys.
            const legacyByKey = new Map<string, PendingOp[]>();
            for (const op of unattributed) {
                if (replacementTables.includes(op.tableName)) {
                    await archiveUnattributedOp(tx, op);
                } else {
                    const key = JSON.stringify([op.tableName, op.pk]);
                    const ops = legacyByKey.get(key) ?? [];
                    ops.push(op);
                    legacyByKey.set(key, ops);
                }
            }
            // Streaming assistants intentionally have no sync operation. Their
            // local progress and lease must survive the same atomic replacement
            // as the outbox, including expired leases recoverable after reload.
            const foregroundRows: Message[] = !holdHistory && tableNames.includes('messages')
                ? await this.db.messages.where('role').equals('assistant').filter((row: Message) => {
                    const data = row.data as Record<string, unknown> | null;
                    return row.pending === true && !row.deleted
                        && typeof data?.generation_lease_id === 'string'
                        && typeof data.background_job_id !== 'string'
                        && typeof data.superseded_by !== 'string'
                        && data.generation_state !== 'superseded';
                }).toArray()
                : [];
            // A compact wire copy must never overwrite the matching full
            // workflow. Keep only identifiers in memory. Temporary copies are
            // outside the page sequence and live for this transaction only.
            const workflowKeys: string[] = [];
            if (!holdHistory && tableNames.includes('messages')) {
                await this.db.messages.where('data.type').equals('workflow-execution').each(row => {
                    if (row.op_id && row.hlc && !row.deleted && syncJsonByteLength(row) > MAX_SYNC_PAYLOAD_BYTES) {
                        workflowKeys.push(row.id);
                    }
                });
            }
            const workflowKey = (id: string) => JSON.stringify([this.generation, 'workflow', id]);
            const staging = tx.table('snapshot_staging');
            for (const id of workflowKeys) {
                if (!shouldContinue()) abortSnapshotApply();
                const local = await this.db.messages.get(id);
                if (!local) abortSnapshotApply();
                await staging.add({ id: workflowKey(id), generation: this.generation, sequence: -2, local });
            }
            const fileRefCounts = new Map<string, number>();
            for (const op of pendingOps) {
                if (
                    op.tableName !== 'file_meta' ||
                    !tableNames.includes('file_meta') ||
                    fileRefCounts.has(op.pk)
                ) continue;
                const local: unknown = await tx.table('file_meta').get(op.pk);
                const count = (local as { ref_count?: unknown } | undefined)?.ref_count;
                if (typeof count === 'number' && Number.isSafeInteger(count) && count >= 0) {
                    fileRefCounts.set(op.pk, count);
                }
            }

            const emptiedTables = new Set<string>();
            for (const tableName of replacementTables) {
                if (!shouldContinue()) abortSnapshotApply();
                if (tableName === 'kv') {
                    await tx.table('kv').toCollection()
                        .filter((row: { name?: string; id?: string }) => !isLocalOnlyKvChange('kv', row.id ?? '', row, localOnlyKv))
                        .delete();
                } else if (!crossHistory && tableName === 'notifications' && this.scope.principalId) {
                    await tx.table(tableName).filter(row => row.user_id === this.scope.principalId).delete();
                } else {
                    await tx.table(tableName).clear();
                    emptiedTables.add(tableName);
                }
            }
            if (replacementTables.length) {
                const replaced = new Set(replacementTables);
                await tx.table('tombstones').toCollection()
                    .filter((row: { tableName?: string; pk?: string }) =>
                        replaced.has(row.tableName ?? '') &&
                        // Other accounts may still need their notification deletion watermarks.
                        !(!crossHistory && row.tableName === 'notifications' && this.scope.principalId) &&
                        !(row.tableName === 'kv' && localOnlyKv.has((row.pk ?? '').replace(/^kv:/, '')))
                    )
                    .delete();
            }

            let nextSequence = 0;
            while (nextSequence < this.sequence) {
                if (!shouldContinue()) abortSnapshotApply();
                const batch = await tx.table('snapshot_staging')
                    .where('[generation+sequence]')
                    .between([this.generation, nextSequence], [this.generation, Number.MAX_SAFE_INTEGER])
                    .limit(STAGE_BATCH_SIZE)
                    .toArray() as SnapshotStageRow[];
                if (!batch.length) throw new Error('Snapshot staging rows are incomplete');
                const rowsByTable = new Map<string, Record<string, unknown>[]>();
                const deletesByTable = new Map<string, string[]>();
                const tombstones: Record<string, unknown>[] = [];
                for (const row of batch) {
                    if (!shouldContinue()) abortSnapshotApply();
                    if (row.sequence !== nextSequence) {
                        throw new Error('Snapshot staging rows are incomplete');
                    }
                    const item = row.item;
                    if (!item) throw new Error('Snapshot staging row is invalid');
                    nextSequence = row.sequence + 1;
                    if (item.kind === 'unavailable') {
                        if (!this.unavailableKeys.has(JSON.stringify([item.tableName, item.pk]))) {
                            throw new Error('Unexpected unavailable record in snapshot staging');
                        }
                        continue;
                    }
                    if (isLocalOnlyKv(item, localOnlyKv)) continue;
                    if (legacyByKey.size) {
                        const key = JSON.stringify([item.tableName, item.pk]);
                        for (const op of legacyByKey.get(key) ?? []) await archiveUnattributedOp(tx, op);
                        legacyByKey.delete(key);
                    }
                    if (item.kind === 'row') {
                        if (!item.payload || typeof item.payload !== 'object' || Array.isArray(item.payload)) {
                            throw new Error(`Snapshot row payload is invalid for ${item.tableName}:${item.pk}`);
                        }
                        const normalized = normalizeSyncPayload(item.tableName, item.pk, item.payload, item.revision);
                        if (!normalized.isValid) {
                            throw new Error(`Snapshot row payload failed validation for ${item.tableName}:${item.pk}: ${normalized.errors?.join('; ') ?? 'unknown validation error'}`);
                        }
                        const rows = rowsByTable.get(item.tableName) ?? [];
                        rows.push(item.tableName === 'file_meta'
                            ? { ...normalized.payload, ref_count: 0 }
                            : normalized.payload);
                        rowsByTable.set(item.tableName, rows);
                        if (item.tableName === 'posts' && normalized.payload.deleted === true
                            && explorerIdentity(item.pk, normalized.payload)) {
                            const deletedAt = Number(normalized.payload.deleted_at ?? normalized.payload.updated_at) || 0;
                            tombstones.push({ id: `posts:${item.pk}`, tableName: 'posts', pk: item.pk,
                                deletedAt, clock: item.revision.clock, hlc: item.revision.hlc, opId: item.revision.opId,
                                serverDeletedAt: deletedAt, syncedAt: deletedAt });
                        }
                    } else {
                        const keys = deletesByTable.get(item.tableName) ?? [];
                        keys.push(item.pk);
                        deletesByTable.set(item.tableName, keys);
                        tombstones.push({
                            id: `${item.tableName}:${item.pk}`,
                            tableName: item.tableName,
                            pk: item.pk,
                            deletedAt: item.serverDeletedAt,
                            clock: item.revision.clock,
                            hlc: item.revision.hlc,
                            opId: item.revision.opId,
                            serverDeletedAt: item.serverDeletedAt,
                            syncedAt: item.serverDeletedAt,
                        });
                    }
                }
                for (const [tableName, rows] of rowsByTable) {
                    // Each staged primary key occurs once. Cleared tables have no
                    // old values for Dexie's updating hooks to fetch.
                    const table = tx.table(tableName);
                    if (emptiedTables.has(tableName)) await table.bulkAdd(rows);
                    else await table.bulkPut(rows);
                }
                for (const [tableName, keys] of deletesByTable) {
                    await tx.table(tableName).bulkDelete(keys);
                }
                if (tombstones.length) await tx.table('tombstones').bulkPut(tombstones);
                // Consumption and replacement roll back together on quota/abort.
                await tx.table('snapshot_staging').bulkDelete(batch.map(row => row.id));
            }

            for (const entry of preserved) {
                if (entry.row) await tx.table(entry.tableName).put(entry.row);
                if (entry.tombstone) await tx.table('tombstones').put(entry.tombstone);
            }
            for (const op of pendingOps) {
                if (!shouldContinue()) abortSnapshotApply();
                await applyPendingOp(tx, op, fileRefCounts.get(op.pk));
            }
            for (const id of workflowKeys) {
                if (!shouldContinue()) abortSnapshotApply();
                const key = workflowKey(id);
                const { local } = await staging.get(key) as { local: Message };
                await staging.delete(key);
                const installed = await this.db.messages.get(id);
                if (!installed || installed.deleted || installed.op_id !== local.op_id ||
                    installed.clock !== local.clock || installed.hlc !== local.hlc) continue;
                if (await this.db.tombstones.get(`messages:${local.id}`)) continue;
                const foreign = await this.db.pending_ops.where('[tableName+pk]').equals(['messages', local.id])
                    .filter(op => op.accountId !== this.scope.principalId && (op as Partial<PendingOp>).stamp?.opId === local.op_id).first();
                if (!foreign) await this.db.messages.update(local.id, { data: local.data });
            }
            for (const row of foregroundRows) {
                if (!shouldContinue()) abortSnapshotApply();
                if (this.unavailableKeys.has(JSON.stringify(['messages', row.id]))) continue;
                const parent = await this.db.threads.get(row.thread_id);
                if (!parent || parent.deleted || await this.db.tombstones.get(`threads:${row.thread_id}`)) continue;
                const canonical = await this.db.messages.get(row.id);
                const tombstone = await this.db.tombstones.get(`messages:${row.id}`);
                const localRevision = revisionOf(row)!;
                // Preserve the existing clock/HLC LWW contract; a newer
                // canonical reply or deletion still supersedes local work.
                if (canonical && compareSyncRevision(localRevision, revisionOf(canonical)!) <= 0) continue;
                if (tombstone && compareSyncRevision(localRevision, revisionOf(tombstone)!) <= 0) continue;
                await tx.table('messages').put(row);
                if (tombstone) await tx.table('tombstones').delete(`messages:${row.id}`);
            }
            if (!shouldContinue()) abortSnapshotApply();
            await tx.table('snapshot_staging').delete(ACTIVE_STAGE);
            if (crossHistory) await tx.table('sync_state').clear();
            if (this.historyIncarnation !== undefined) await tx.table('sync_state').put({
                id: 'sync_history', historyIncarnation: this.historyIncarnation, phase: 'ready', resetTarget: null, firstBindEligible: false,
                cursor: 0, deviceId, lastSyncAt: Date.now(),
            });
            await invalidateFirstBindEligibility(tx);
            await tx.table('sync_state').put({
                historyIncarnation: this.historyIncarnation,
                id: getSyncStateId(this.scope),
                cursor: this.highWatermark,
                lastSyncAt: Date.now(),
                deviceId,
            });
            if (this.receipt) {
                const pendingTail: SnapshotTailRow = {
                    id: snapshotTailId(this.scope), snapshotGeneration: this.generation, snapshotBinding: this.receipt.binding,
                    historyIncarnation: this.historyIncarnation, cursor: this.highWatermark, lastSyncAt: 0,
                    deviceId, downloadedRecords: this.receipt.totalPulled,
                    ...(this.receipt.totalRecords === undefined ? {} : { totalRecords: this.receipt.totalRecords }),
                };
                await tx.table('sync_state').put(pendingTail);
            }
        });

        if (crossHistory) clearRecentOpIds();
        // Recovery itself resolves quarantine entries, so retention runs here too.
        await pruneResolvedQuarantineBestEffort(this.db);
        return this.highWatermark;
    }

    getHistoryIncarnation(): string | undefined { return this.historyIncarnation; }

    async dispose(): Promise<void> {
        try {
            await this.db.transaction('rw', this.db.snapshot_staging, async () => {
                const active = await this.db.snapshot_staging.get(ACTIVE_STAGE);
                if (this.owns(active)) {
                    await this.db.snapshot_staging.clear();
                }
            });
        } catch (error) {
            // The cursor and materialized rows have already committed. Stale
            // stage rows are discarded on the next attempt.
            console.warn('[SnapshotStager] Failed to clean temporary rows:', error);
        }
    }
}

/** Compatibility entry point for callers with an already collected chain. */
export async function applySnapshotChain(
    db: Or3DB,
    pages: SnapshotResponse[],
    scope: SyncScope,
    deviceId: string,
    shouldContinue: () => boolean = () => true,
    replacementTables: string[] = []
): Promise<number> {
    const stager = new SnapshotStager(db, scope);
    await stager.start();
    try {
        for (const page of pages) await stager.appendPage(page);
        return await stager.apply(deviceId, shouldContinue, replacementTables);
    } finally {
        await stager.dispose();
    }
}
