import { expect, it, vi } from 'vitest';
import { compareSyncRevision } from '../revision';
import { nextSyncClock, prepareSyncWrite } from '../prepare-sync-write';
import { MAX_SYNC_CLOCK, SnapshotRevisionSchema } from '../schemas';
import { sanitizePayloadForSync } from '../sanitize';

it.each(['opId', 'hlc'])('orders %s like UTF-8 BINARY collation', key => {
    const base = { clock: 1, hlc: 'a', opId: 'b' };
    const a = { ...base, [key]: '😀\u{10000}' };
    const b = { ...base, [key]: '😀\ue000' };
    expect(compareSyncRevision(a, b)).toBe(1);
    expect(compareSyncRevision(b, a)).toBe(-1);
    expect(compareSyncRevision(a, a)).toBe(0);
});

it('admits the last sendable clock and refuses to increment it', () => {
    const stamp = { clock: MAX_SYNC_CLOCK, hlc: 'a', deviceId: 'd', opId: crypto.randomUUID() };
    const input = { tableName: 'kv', pk: 'k', operation: 'delete', stamp };
    expect(SnapshotRevisionSchema.safeParse(stamp).success).toBe(true);
    expect(prepareSyncWrite(input).stamp.clock).toBe(MAX_SYNC_CLOCK);
    expect(nextSyncClock(MAX_SYNC_CLOCK - 1)).toBe(MAX_SYNC_CLOCK);
    expect(() => nextSyncClock(MAX_SYNC_CLOCK)).toThrow(/exhausted/);
    for (const clock of [Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER + 1, -1, 0.5]) {
        expect(SnapshotRevisionSchema.safeParse({ ...stamp, clock }).success).toBe(false);
        expect(() => prepareSyncWrite({ ...input, stamp: { ...stamp, clock } })).toThrow(/stamp/);
    }
});

it('backfills thread times in whole Unix seconds', () => {
    const now = vi.spyOn(Date, 'now').mockReturnValue(1234567890123);
    try {
        expect(sanitizePayloadForSync('threads', {}, 'put')).toMatchObject({ created_at: 1234567890, updated_at: 1234567890 });
    } finally { now.mockRestore(); }
});
