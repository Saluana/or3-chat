import 'fake-indexeddb/auto';
import Dexie from 'dexie';
import { expect, it, vi } from 'vitest';
import type { Or3DB } from '~/db/client';
import { captureTurnReads, readTurnInput } from '../turnReads';

it('only reuses prior rows across the accepted pair and invalidates grants on writes', async () => {
    const db = new Dexie('turn-reads-' + crypto.randomUUID());
    db.version(1).stores({ current_messages: 'id,thread_id', current_kv: 'id,name' });
    try {
        await db.open();
        const messages = db.table('current_messages');
        const reads = captureTurnReads();
        expect(reads.unchanged()).toBe(true);
        await db.transaction('rw', messages, async () => {
            await messages.add({ id: 'user', thread_id: 'thread' });
            await messages.add({ id: 'assistant', thread_id: 'thread' });
        });
        expect(reads.unchanged()).toBe(false);
        expect(reads.priorMessagesCurrent('user', 'assistant')).toBe(true);
        expect(reads.priorMessagesCurrent('user', 'different')).toBe(false);
        expect(reads.preferencesCurrent()).toBe(true);
        await db.table('current_kv').put({ id: 'prefs', name: 'chat-tools:thread' });
        expect(reads.preferencesCurrent()).toBe(false);
        await messages.update('user', { data: 'changed' });
        expect(reads.priorMessagesCurrent('user', 'assistant')).toBe(false);
    } finally { await db.delete(); }
});

it('does not retry after cancellation or a change of workspace during backoff', async () => {
    vi.useFakeTimers();
    try {
        let current = true;
        const cause = new DOMException('Interrupted', 'AbortError');
        const query = vi.fn().mockRejectedValueOnce(cause).mockResolvedValue('stale');
        const pending = readTurnInput({} as Or3DB, () => current, query);
        const rejected = expect(pending).rejects.toBe(cause);
        await vi.advanceTimersByTimeAsync(50);
        current = false;
        await vi.runAllTimersAsync();
        await rejected;
        expect(query).toHaveBeenCalledOnce();
    } finally { vi.useRealTimers(); }
});

it.each(['QuotaExceededError', 'VersionError', 'ConstraintError', 'TypeError'])(
    'does not retry a permanent %s failure', async name => {
        const failure = new DOMException('Permanent', name);
        const query = vi.fn().mockRejectedValue(failure);
        await expect(readTurnInput({} as Or3DB, () => true, query)).rejects.toBe(failure);
        expect(query).toHaveBeenCalledOnce();
    },
);

it('leaves transaction recovery to the transaction owner', async () => {
    const db = new Dexie('turn-transaction-' + crypto.randomUUID());
    db.version(1).stores({ items: 'id' });
    const failure = new DOMException('Interrupted', 'TransactionInactiveError');
    const query = vi.fn().mockRejectedValue(failure);
    try {
        await expect(db.transaction('rw', 'items', () =>
            readTurnInput(db as Or3DB, () => true, query)
        )).rejects.toMatchObject({ name: failure.name });
        expect(query).toHaveBeenCalledOnce();
    } finally { await db.delete(); }
});
