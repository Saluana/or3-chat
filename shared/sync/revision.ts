import type { SnapshotRevision } from './types';

export type SyncRevision = SnapshotRevision;

// SQLite BINARY compares UTF-8 bytes. JS relational operators compare UTF-16
// units, which sort supplementary characters before some BMP characters.
function compareCodePoints(left: string, right: string): number {
    let i = 0;
    while (i < left.length && i < right.length) {
        const a = left.codePointAt(i)!;
        const b = right.codePointAt(i)!;
        if (a !== b) return a > b ? 1 : -1;
        i += a > 0xffff ? 2 : 1;
    }
    return Math.sign(left.length - right.length);
}

/**
 * Total ordering for every sync put, delete, materialized row, and tombstone.
 * Positive means `left` wins, negative means `right` wins, and zero means the
 * revisions are identical. Strings use code-point order so all runtimes agree.
 */
export function compareSyncRevision(
    left: SyncRevision,
    right: SyncRevision
): number {
    if (left.clock !== right.clock) {
        return left.clock > right.clock ? 1 : -1;
    }
    if (left.hlc !== right.hlc) {
        return compareCodePoints(left.hlc, right.hlc);
    }
    if (left.opId !== right.opId) {
        return compareCodePoints(left.opId, right.opId);
    }
    return 0;
}

export function incomingRevisionWins(
    incoming: SyncRevision,
    current: SyncRevision
): boolean {
    return compareSyncRevision(incoming, current) > 0;
}
