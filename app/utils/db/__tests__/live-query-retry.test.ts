import 'fake-indexeddb/auto';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { Or3DB } from '~/db/client';
import { retryLiveQuery } from '../live-query-retry';

let db: Or3DB;
beforeEach(async () => {
    db = new Or3DB('retry-' + crypto.randomUUID());
    await db.open();
});
afterEach(async () => { vi.restoreAllMocks(); await db.delete(); });

it.each(['AbortError', 'DatabaseClosedError', 'UnknownError'])(
    'restores a real Dexie subscription after %s and observes subsequent writes', async name => {
        const close = vi.spyOn(db, 'close');
        const values: number[] = [];
        const error = vi.fn();
        let fail = true;
        const sub = retryLiveQuery(async () => {
            const row = await db.sync_state.get('test');
            if (fail) {
                fail = false;
                throw new DOMException('Connection to Indexed Database server lost', name);
            }
            return row?.cursor ?? 0;
        }, db, () => true, [5]).subscribe({ next: value => values.push(value), error });
        try {
            await vi.waitFor(() => expect(values).toEqual([0]));
            await db.sync_state.put({ id: 'test', cursor: 1, lastSyncAt: 0, deviceId: '' });
            await vi.waitFor(() => expect(values).toEqual([0, 1]));
            expect(error).not.toHaveBeenCalled();
            expect(close).toHaveBeenCalledTimes(name === 'UnknownError' ? 1 : 0);
        } finally { sub.unsubscribe(); }
    },
);

it('reports the original interruption once, then detaches on exhaustion', async () => {
    const cause = new DOMException('interrupted', 'AbortError');
    const read = vi.fn(async () => { await db.sync_state.count(); throw cause; });
    const error = vi.fn();
    const sub = retryLiveQuery(read, db, () => true, [1, 2]).subscribe({ next: vi.fn(), error });
    try {
        await vi.waitFor(() => expect(error).toHaveBeenCalledWith(cause));
        await db.sync_state.put({ id: 'test', cursor: 1, lastSyncAt: 0, deviceId: '' });
        await new Promise(resolve => setTimeout(resolve, 30));
        expect(error).toHaveBeenCalledTimes(1);
        expect(read).toHaveBeenCalledTimes(3);
    } finally { sub.unsubscribe(); }
});

it('ignores a dropped connection reported by a superseded workspace', async () => {
    let current = true;
    const close = vi.spyOn(db, 'close');
    const error = vi.fn();
    const read = vi.fn(async () => {
        await db.sync_state.count();
        current = false;
        throw new DOMException('Connection to Indexed Database server lost', 'UnknownError');
    });
    const sub = retryLiveQuery(read, db, () => current, [1]).subscribe({ next: vi.fn(), error });
    try {
        await vi.waitFor(() => expect(current).toBe(false));
        expect(close).not.toHaveBeenCalled();
        expect(error).not.toHaveBeenCalled();
        expect(read).toHaveBeenCalledTimes(1);
    } finally { sub.unsubscribe(); }
});
