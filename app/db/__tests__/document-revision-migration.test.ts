import { describe, expect, it } from 'vitest';
import { isolatedDatabase } from './fixtures/workspace';

describe('document revision index migration', () => {
    it('upgrades v13 to v14 without modifying existing posts', async () => {
        const database = isolatedDatabase('document-revision-migration');
        const existing = {
            id: 'existing-document',
            title: 'Untouched document',
            content: JSON.stringify({ type: 'doc', content: [{ type: 'paragraph' }] }),
            postType: 'document',
            created_at: 10,
            updated_at: 20,
            deleted: false,
            clock: 7,
            meta: '[]',
            file_hashes: JSON.stringify(['sha256-image']),
        };

        const legacy = database.legacy();
        legacy.version(13).stores({
            posts: 'id, title, postType, deleted, created_at, updated_at',
        });
        await legacy.open();
        await legacy.table('posts').put(existing);
        legacy.close();

        const upgraded = await database.open();

        expect(await upgraded.posts.get(existing.id)).toEqual(existing);
        expect(await upgraded.posts.where('[postType+title]')
            .equals(['document', existing.title]).primaryKeys()).toEqual([existing.id]);
    });
});
