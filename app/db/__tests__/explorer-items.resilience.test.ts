import 'fake-indexeddb/auto';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { explorerItemKey } from '~~/shared/explorer/records';
import { FILE_CATALOG_POST_TYPE, WORKSPACE_ITEM_META_KEY } from '~~/shared/posts/workspace-item';
import { Or3DB } from '../client';
import { listExplorerItems } from '../explorer-items';
import { PostSchema } from '../schema';

let db: Or3DB;
const hash = 'sha256:' + 'a'.repeat(64);
const trash = JSON.stringify({ [WORKSPACE_ITEM_META_KEY]: { version: 1, trashed_at: 10 } });

beforeEach(async () => {
    db = new Or3DB('explorer-resilience-' + crypto.randomUUID());
    const doc = PostSchema.parse({ id: 'z', postType: 'doc', title: 'Z', created_at: 1, updated_at: 1 });
    const file = { ...doc, id: 'file', postType: FILE_CATALOG_POST_TYPE, file_hashes: JSON.stringify([hash]) };
    await db.posts.bulkAdd([
        doc, { ...doc, id: 'a', updated_at: 2 }, { ...doc, id: 'trash', meta: trash },
        { ...doc, id: 'deleted', deleted: true }, { ...doc, id: 'bad', meta: '{' },
        file, { ...file, id: 'trashed-file', meta: trash }, { ...file, id: 'invalid', file_hashes: '[]' },
        { ...file, id: 'missing', file_hashes: JSON.stringify(['sha256:' + 'b'.repeat(64)]) },
    ]);
    await db.file_meta.put({ hash, name: 'file', mime_type: 'image/png', kind: 'image', deleted: false,
        created_at: 1, updated_at: 1, clock: 1, size_bytes: 5, ref_count: 1 });
});
afterEach(async () => { vi.restoreAllMocks(); await db.delete(); });

it('rebuilds ordered Explorer keys and preserves membership, trash and the file join', async () => {
    const members = new Set([explorerItemKey({ kind: 'file', item_id: 'file' }),
        explorerItemKey({ kind: 'document', item_id: 'a' })]);
    const read = async () => [
        await listExplorerItems(db, 'active'),
        await listExplorerItems(db, 'trash'),
        await listExplorerItems(db, 'active', members),
    ];
    const where = vi.spyOn(db.posts, 'where');
    const expected = await read();
    expect(expected.map(rows => rows.map(row => row.id))).toEqual([
        ['z', 'a', 'file'], ['trash', 'trashed-file'], ['a', 'file'],
    ]);
    expect(expected[0]?.at(-1)?.file?.hash).toBe(hash);
    expect(where).not.toHaveBeenCalledWith('postType');

    const eachKey = db.Collection.prototype.eachKey;
    vi.spyOn(db.Collection.prototype, 'eachKey').mockImplementationOnce(function (this: typeof db.Collection.prototype, ...args) {
        return eachKey.apply(this, args).then(() => { throw new Error('interrupted cursor'); });
    });
    expect(await listExplorerItems(db, 'active')).toEqual(expected[0]);
    where.mockClear();
    vi.spyOn(IDBIndex.prototype, 'openKeyCursor').mockImplementation(() => { throw new Error('key cursor'); });
    expect(await read()).toEqual(expected);
    expect(where.mock.calls.filter(([index]) => String(index) === 'postType')).toHaveLength(6);
});
