import 'fake-indexeddb/auto';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { Or3DB } from '~/db/client';
import type { Message } from '~/db/schema';
import { encodeCanonicalChatSeek, type CanonicalChatSeek } from '~~/shared/chat/history-reader';
import { readCapturedHistory } from '../history-reader';

let db: Or3DB;
const message = (id: string, index: number, order_key?: string): Message => ({
    id, index, order_key, thread_id: 'history', role: 'user', data: { content: id },
    deleted: false, created_at: 1, updated_at: 1, clock: 1,
});
const rejectIndex = (): never => { throw new DOMException('Index unavailable', 'DataError'); };
const read = (backward: boolean, key?: CanonicalChatSeek['key'], limit = 2) =>
    readCapturedHistory(db, { kind: 'thread_page', thread_id: 'history', limit,
        cursor: encodeCanonicalChatSeek({ thread_id: 'history', backward, key }) });

beforeEach(async () => {
    db = new Or3DB('history-resilience-' + crypto.randomUUID());
    await db.messages.bulkAdd([
        message('before', 0), message('z', 1), message('a', 1, 'later'),
        message('b', 2, 'second'), message('c', 2, 'first'), message('after', 3),
        { ...message('unrelated', 1), thread_id: 'other' },
    ]);
});
afterEach(async () => { vi.restoreAllMocks(); await db.delete(); });

// Counts on thread_id are normal. Only a rejected compound query may fetch
// all message values through that index.
function trackThreadReads() {
    const reads = vi.spyOn(IDBIndex.prototype, 'getAll');
    return () => reads.mock.contexts.filter(index => index instanceof IDBIndex && index.name === 'thread_id');
}

it.each(['keys', 'primaryKeys'] as const)('keeps partial and consumed ties when %s fails', async method => {
    const scans = trackThreadReads();
    const valueReads = vi.spyOn(db.Collection.prototype, 'toArray');
    const pages = async () => [
        await read(false, [1, '', 'z']), await read(true, [2, 'second', 'b']),
        await read(false, [1, 'later', 'a']), await read(true, [2, 'first', 'c']),
    ];
    const expected = await pages();
    expect(expected.map(page => page.messages?.map(row => row.id))).toEqual([['a'], ['c'], ['c', 'b'], ['a', 'z']]);
    expect(scans()).toHaveLength(0);
    expect(valueReads).toHaveBeenCalledTimes(4);

    valueReads.mockClear();
    const fault = vi.spyOn(db.Collection.prototype, method).mockRejectedValue(new Error('key read'));
    const results = await pages();
    expect(results.slice(0, 2)).toEqual(expected.slice(0, 2));
    expect(results.slice(2)).toEqual([{ status: 'scope_incomplete' }, { status: 'scope_incomplete' }]);
    expect(fault).toHaveBeenCalledTimes(4);
    expect(valueReads).toHaveBeenCalledTimes(4);
    expect(scans()).toHaveLength(0);
    expect(await read(false, [1, 'later', 'a'], 4)).toMatchObject({
        examined_rows: 4, messages: [{ id: 'c' }, { id: 'b' }],
    });
});

it.each([false, true])('bounds fallback content reads and preserves ordering (backward=%s)', async backward => {
    const scans = trackThreadReads();
    const expected = await read(backward, undefined, 7);
    vi.spyOn(db.WhereClause.prototype, 'between').mockImplementation(rejectIndex);
    expect(await read(backward)).toEqual({ status: 'scope_incomplete' });
    expect(scans()).toHaveLength(0);
    expect(await read(backward, undefined, 7)).toEqual(expected);
    expect(scans()).toHaveLength(1);
});

it('falls back after the count succeeds but the page range fails', async () => {
    const scans = trackThreadReads();
    const expected = await read(false, undefined, 7);
    expect(scans()).toHaveLength(0);
    vi.spyOn(db.Collection.prototype, 'toArray').mockImplementationOnce(rejectIndex);
    expect(await read(false, undefined, 7)).toEqual(expected);
    expect(scans()).toHaveLength(1);
});

it('does not silently skip a message without an index on either path', async () => {
    await db.messages.update('z', { index: undefined });
    const scans = trackThreadReads();
    const expected = await read(false, undefined, 7);
    expect(expected).toEqual({ status: 'scope_incomplete' });
    expect(scans()).toHaveLength(0);
    vi.spyOn(db.WhereClause.prototype, 'between').mockImplementation(rejectIndex);
    expect(await read(false, undefined, 7)).toEqual(expected);
    expect(scans()).toHaveLength(1);
});

it('does not hydrate a large thread when the compound index rejects', async () => {
    await db.messages.bulkAdd(Array.from({ length: 1000 }, (_, i) => message('more-' + i, i + 4)));
    const reads = vi.fn(row => row);
    db.messages.hook('reading', reads);
    vi.spyOn(db.WhereClause.prototype, 'between').mockImplementation(rejectIndex);
    expect(await read(true, undefined, 20)).toEqual({ status: 'scope_incomplete' });
    expect(reads).not.toHaveBeenCalled();
});
