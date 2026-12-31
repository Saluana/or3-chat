import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Or3DB } from '../client';
import type { FileMeta } from '../schema';
import * as util from '../util';
import { openTestWorkspace } from './fixtures/workspace';
import { installTestHooks } from './fixtures/hooks';
import { baseMeta as image } from './fixtures/files';

import {
    getFileMeta,
    hardDeleteMany,
    restoreMany,
    softDeleteFile,
    softDeleteMany,
} from '../files';

let db: Or3DB;
const baseMeta = (overrides: Parameters<typeof image>[0]) => image(overrides, 1);

describe('files soft delete', () => {
    beforeEach(async () => {
        ({ db } = await openTestWorkspace('files-soft-delete'));
        installTestHooks();
        vi.spyOn(util, 'nowSec').mockReturnValue(1000);
    });
    afterEach(() => { vi.restoreAllMocks(); });

    it('derives a safe generic kind for legacy rows without kind metadata', async () => {
        // Keep the short legacy hash while exercising kind normalization.
        vi.spyOn(util, 'parseOrThrow').mockImplementationOnce((_schema, data) => data);
        const legacy = baseMeta({
            hash: 'legacy-kind',
            kind: undefined as unknown as FileMeta['kind'],
            mime_type: 'text/html',
        });
        await db.file_meta.put(legacy);

        await expect(getFileMeta('legacy-kind')).resolves.toMatchObject({
            kind: 'file',
            mime_type: 'text/html',
        });
    });

    describe('softDeleteFile', () => {
        it('sets deleted_at timestamp on soft delete', async () => {
            const meta = baseMeta({ hash: 'test-hash', deleted: false });
            await db.file_meta.put(meta);
            vi.mocked(util.nowSec).mockReturnValue(12345);

            await softDeleteFile('test-hash');

            const stored = await db.file_meta.get('test-hash');
            expect(stored).toBeDefined();
            expect(stored!.deleted).toBe(true);
            expect(stored!.deleted_at).toBe(12345);
            expect(stored!.updated_at).toBe(12345);
        });

        it('does nothing when hash is not found', async () => {
            await softDeleteFile('missing-hash');

            expect(await db.file_meta.toArray()).toHaveLength(0);
        });
    });

    describe('softDeleteMany', () => {
        it('sets deleted_at timestamp on all soft-deleted files', async () => {
            const metas = [
                baseMeta({ hash: 'hash-1', deleted: false }),
                baseMeta({ hash: 'hash-2', deleted: false }),
                baseMeta({ hash: 'hash-3', deleted: false }),
            ];
            await db.file_meta.bulkPut(metas);
            vi.mocked(util.nowSec).mockReturnValue(99999);

            await softDeleteMany(['hash-1', 'hash-2', 'hash-3']);

            for (const hash of ['hash-1', 'hash-2', 'hash-3']) {
                const stored = await db.file_meta.get(hash);
                expect(stored).toBeDefined();
                expect(stored!.deleted).toBe(true);
                expect(stored!.deleted_at).toBe(99999);
            }
        });

        it('skips already deleted files and reports only affected hashes', async () => {
            const metas = [
                baseMeta({ hash: 'already-deleted', deleted: true, deleted_at: 100 }),
                baseMeta({ hash: 'not-deleted', deleted: false }),
            ];
            await db.file_meta.bulkPut(metas);
            vi.mocked(util.nowSec).mockReturnValue(500);

            const affected = await softDeleteMany([
                'already-deleted',
                'not-deleted',
                'missing',
            ]);

            expect(affected).toEqual(['not-deleted']);
            // Already deleted should keep original deleted_at
            const alreadyDeleted = await db.file_meta.get('already-deleted');
            expect(alreadyDeleted!.deleted_at).toBe(100);

            // Not deleted should get new deleted_at
            const notDeleted = await db.file_meta.get('not-deleted');
            expect(notDeleted!.deleted).toBe(true);
            expect(notDeleted!.deleted_at).toBe(500);
        });

        it('handles empty and duplicate hashes', async () => {
            const metas = [baseMeta({ hash: 'single', deleted: false })];
            await db.file_meta.bulkPut(metas);
            vi.mocked(util.nowSec).mockReturnValue(1000);

            const affected = await softDeleteMany([
                'single',
                'single',
                '',
                'single',
            ]);

            expect(affected).toEqual(['single']);
            const stored = await db.file_meta.get('single');
            expect(stored!.deleted).toBe(true);
            expect(stored!.deleted_at).toBe(1000);
        });
    });

    describe('restoreMany', () => {
        it('restores only deleted rows and reports affected hashes', async () => {
            await db.file_meta.bulkPut([
                baseMeta({ hash: 'deleted', deleted: true, deleted_at: 5 }),
                baseMeta({ hash: 'active', deleted: false }),
            ]);
            vi.mocked(util.nowSec).mockReturnValue(2000);

            const restored = await restoreMany(['deleted', 'active', 'missing']);

            expect(restored).toEqual(['deleted']);
            const stored = await db.file_meta.get('deleted');
            expect(stored!.deleted).toBe(false);
            expect(stored!.updated_at).toBe(2000);
        });
    });

    describe('hardDeleteMany', () => {
        it('removes metadata and blobs for unique hashes', async () => {
            await db.file_meta.bulkPut([
                baseMeta({ hash: 'keep', deleted: false }),
                baseMeta({ hash: 'remove-1', deleted: false }),
                baseMeta({ hash: 'remove-2', deleted: true }),
            ]);

            const deleteBlob = vi.spyOn(db.file_blobs, 'delete');
            const removed = await hardDeleteMany([
                'remove-1',
                'remove-1',
                'remove-2',
                '',
                'missing',
            ]);

            expect(removed).toEqual(['remove-1', 'remove-2', 'missing']);
            expect((await db.file_meta.toArray()).map((row) => row.hash)).toEqual(['keep']);
            expect(deleteBlob.mock.calls.map(([hash]) => hash)).toEqual([
                'remove-1',
                'remove-2',
                'missing',
            ]);
        });
    });
});
