import { isLocalOnlyKvChange } from '~~/shared/sync/local-only-kv';
import { getLocalOnlyKvNames } from './hook-bridge';
import type { PendingOp, SyncState } from '~~/shared/sync/types';
import type { Transaction } from 'dexie';
import type { SyncQuarantineRow } from '~/db/client';
import { isSyncTable } from '~~/shared/sync/incoming-records';

function field(value: unknown, key: string): unknown {
    return value && typeof value === 'object' ? (value as Record<string, unknown>)[key] : undefined;
}

// Older entries may contain both the server envelope and the raw local
// row. Check every representation, including a mismatched id or name.
export function containsPrivateKv(entry: SyncQuarantineRow): boolean {
    if (entry.tableName !== 'kv') return false;
    if (entry.pendingIntent && !Array.isArray(entry.pendingIntent)) return true;
    const names = getLocalOnlyKvNames();
    return [entry.localRow, entry.localTombstone, entry.op, entry.serverWinner, ...(entry.pendingIntent ?? [])]
        .some(value => isLocalOnlyKvChange('kv', entry.pk, value, names)
            || isLocalOnlyKvChange('kv', entry.pk, field(value, 'payload'), names)
            || isLocalOnlyKvChange('kv', entry.pk, field(field(value, 'record'), 'payload'), names));
}

/** Incoming evidence never removes, re-stamps or reconstructs pending work. */
export async function retainIncomingEvidenceInTx(tx: Transaction, input: {
    tableName: string;
    pk: string;
    source: 'incoming_pull' | 'incoming_snapshot';
    reference: string | number;
    evidenceRef?: string;
    reason: string;
    record: unknown;
    historyIncarnation?: string;
    principalId?: string;
}): Promise<SyncQuarantineRow | undefined> {
    const history = (tx.storeNames.includes(tx.db.table('sync_state').name) ? await tx.table('sync_state').get('sync_history') : undefined) as SyncState | undefined;
    const known = isSyncTable(input.tableName);
    const localRow: unknown = known ? await tx.table(input.tableName).get(input.pk) : undefined;
    const user = field(localRow, 'user_id');
    const notification = input.tableName === 'notifications';
    const owner = input.principalId ?? (notification && typeof user === 'string' ? user : undefined);
    const id = JSON.stringify(['incoming', input.historyIncarnation ?? history?.historyIncarnation ?? 'unknown', input.source, input.reference, input.tableName, input.pk, owner ?? null]);
    const entries = tx.table('sync_quarantine');
    const existing = await entries.get(id) as SyncQuarantineRow | undefined;
    if (existing) return existing;
    const intents: PendingOp[] = known
        ? await tx.table<PendingOp>('pending_ops').where('[tableName+pk]').equals([input.tableName, input.pk]).toArray()
        : [];
    const pendingIntent = intents.filter(op => op.accountId === owner);
    const canCopyLocal = pendingIntent.length === intents.length && (!notification || !!owner && user === owner);
    const localTombstone: unknown = known && canCopyLocal
        ? await tx.table('tombstones').get(`${input.tableName}:${input.pk}`) : undefined;
    const remoteUser = field(field(input.record, 'payload'), 'user_id');
    if (notification && (!owner || remoteUser !== undefined && remoteUser !== owner)) return;
    const entry: SyncQuarantineRow = {
        id, variant: 'incoming', tableName: input.tableName, pk: input.pk,
        source: input.source, status: 'quarantined', evidenceRef: input.evidenceRef,
        op: input.record, diagnostics: [input.reason.slice(0, 256)],
        accountId: owner, localRow: canCopyLocal ? localRow : undefined, localTombstone, pendingIntent, quarantinedAt: Date.now(),
    };
    if (containsPrivateKv(entry)) {
        // Preserve a diagnostic and opaque reference without persisting
        // private payloads, pending operations or local copies.
        entry.op = null;
        delete entry.localRow;
        delete entry.localTombstone;
        delete entry.pendingIntent;
    }
    await entries.put(entry);
    return entry;
}

export function isStorageQuotaError(error: unknown): boolean {
    if (!error || typeof error !== 'object') return false;
    const value = error as { name?: string; inner?: unknown; cause?: unknown; failures?: unknown[] };
    return value.name === 'QuotaExceededError' ||
        (value.name === 'BulkError' && Array.isArray(value.failures) && value.failures.some(isStorageQuotaError)) ||
        (!!value.inner && value.inner !== error && isStorageQuotaError(value.inner)) ||
        (!!value.cause && value.cause !== error && isStorageQuotaError(value.cause));
}
