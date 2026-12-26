import 'fake-indexeddb/auto';
import { afterEach, expect, it, vi } from 'vitest';
import { evictWorkspaceDb, getDb, setActiveWorkspaceDb } from '../client';
import { listDocumentFileHashes } from '../documents';
import { PostSchema } from '../schema';

const workspace = 'document-resilience-' + crypto.randomUUID();
afterEach(async () => {
    vi.restoreAllMocks();
    const db = getDb();
    setActiveWorkspaceDb(null);
    evictWorkspaceDb(workspace);
    await db.delete();
});

it('preserves sparse reference ordering and deduplication when a key cursor fails', async () => {
    const db = setActiveWorkspaceDb(workspace);
    const doc = PostSchema.parse({ id: 'a', title: 'Document', postType: 'doc', created_at: 1,
        updated_at: 1, file_hashes: '["z","a"]' });
    await db.posts.bulkAdd([
        doc, { ...doc, id: 'z', file_hashes: '["a",null,"b","a"]' },
        { ...doc, id: 'empty', file_hashes: '' }, { ...doc, id: 'null', file_hashes: null },
        { ...doc, id: 'invalid', file_hashes: '{' },
        { ...doc, id: 'deleted', deleted: true, file_hashes: '["deleted"]' },
        { ...doc, id: 'other', postType: 'other', file_hashes: '["other"]' },
    ]);
    const where = vi.spyOn(db.posts, 'where');
    const expected = await listDocumentFileHashes();
    expect(expected).toEqual(['a', 'b', 'z']);
    expect(where).not.toHaveBeenCalledWith('postType');

    vi.spyOn(IDBIndex.prototype, 'openKeyCursor').mockImplementation(() => { throw new Error('key cursor'); });
    expect(await listDocumentFileHashes()).toEqual(expected);
    expect(where).toHaveBeenCalledWith('postType');
});
