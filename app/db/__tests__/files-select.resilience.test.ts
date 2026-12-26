import 'fake-indexeddb/auto';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { evictWorkspaceDb, setActiveWorkspaceDb, type Or3DB } from '../client';
import { listImagePage, listImageSummaries } from '../files-select';
import type { FileMeta } from '../schema';

let db: Or3DB;
let workspace: string;
const image = (hash: string, overrides: Partial<FileMeta> = {}): FileMeta => ({
    hash, name: hash + '.png', kind: 'image', mime_type: 'image/png', created_at: 1, updated_at: 1,
    deleted: false, size_bytes: 30, clock: 1, ref_count: 1, ...overrides,
});

beforeEach(async () => {
    workspace = 'gallery-resilience-' + crypto.randomUUID();
    db = setActiveWorkspaceDb(workspace);
    await db.file_meta.bulkAdd([
        image('B', { name: 'z.png' }), image('a', { name: 'a.png' }),
        image('c', { created_at: 2, size_bytes: 10 }), image('d', { created_at: 3, size_bytes: 20 }),
        image('e', { created_at: 3, size_bytes: 20 }), image('other', { created_at: 9 }),
        image('trash', { deleted: true }), image('pdf', { mime_type: 'application/pdf' }),
        image('generic', { kind: 'file' }), image('legacy', { kind: undefined }),
        image('bad', { created_at: NaN, size_bytes: NaN }),
    ]);
});
afterEach(async () => {
    vi.restoreAllMocks();
    setActiveWorkspaceDb(null);
    evictWorkspaceDb(workspace);
    await db.delete();
});

it('rebuilds trusted summaries in covering-index order after a partially delivered scan', async () => {
    const scan = vi.spyOn(db.file_meta, 'each');
    const expected = await listImageSummaries();
    expect(expected.map(row => row.hash)).toEqual(['a', 'c', 'd', 'e', 'legacy', 'other', 'B', 'trash']);
    expect(scan).not.toHaveBeenCalled();

    vi.spyOn(db.Collection.prototype, 'eachKey').mockImplementationOnce(callback => {
        const key = ['active', 'partial', 'image/png', 1, 1, 'partial'];
        callback(key, { key, primaryKey: 'partial' });
        throw new Error('interrupted key cursor');
    });
    expect(await listImageSummaries()).toEqual(expected);
    expect(scan).toHaveBeenCalledTimes(1);
});

it.each(['newest', 'oldest', 'largest', 'smallest'] as const)(
    'preserves %s hash ties, membership, lookahead and exclusive cursors', async sort => {
        const query = { state: 'active' as const, sort, limit: 2,
            hashes: new Set(['a', 'B', 'c', 'd', 'e', 'trash', 'pdf', 'generic', 'bad']) };
        const read = async () => {
            const first = await listImagePage(query);
            const second = await listImagePage({ ...query, cursor: first.nextCursor });
            const third = await listImagePage({ ...query, cursor: second.nextCursor });
            const trash = await listImagePage({ ...query, state: 'trash' });
            return [first, second, third, trash];
        };
        const scan = vi.spyOn(db.file_meta, 'each');
        const expected = await read();
        expect(expected.map(page => page.items.length)).toEqual([2, 2, 1, 1]);
        expect(scan).not.toHaveBeenCalled();

        vi.spyOn(IDBIndex.prototype, 'openKeyCursor').mockImplementation(() => { throw new Error('key cursor'); });
        expect(await read()).toEqual(expected);
        expect(scan).toHaveBeenCalledTimes(4);
    }
);

it('advances past the last selected hash even if it vanishes before hydration', async () => {
    const scan = vi.spyOn(db.file_meta, 'each');
    const bulkGet = db.file_meta.bulkGet.bind(db.file_meta);
    vi.spyOn(db.file_meta, 'bulkGet').mockImplementation(keys => bulkGet(keys).then(rows => {
        rows[1] = undefined;
        return rows;
    }));
    const read = () => listImagePage({ state: 'active', sort: 'newest', limit: 2 });
    const expected = await read();
    expect(expected).toMatchObject({ missing: 1, hasMore: true, nextCursor: { last: [3, 'e'] } });
    expect(scan).not.toHaveBeenCalled();

    vi.spyOn(db.WhereClause.prototype, 'between').mockImplementationOnce(() => { throw new Error('compound bound'); });
    expect(await read()).toEqual(expected);
    expect(scan).toHaveBeenCalledTimes(1);
});
