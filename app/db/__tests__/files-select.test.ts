import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Or3DB } from '../client';
import type { FileMeta } from '../schema';
import * as util from '../util';
import { openTestWorkspace } from './fixtures/workspace';
import { baseMeta } from './fixtures/files';

import {
    listAllImageMetas,
    listImageMetasPaged,
    updateFileName,
} from '../files-select';

let db: Or3DB;

describe('files-select helpers', () => {
    beforeEach(async () => {
        ({ db } = await openTestWorkspace('files-select'));
        vi.spyOn(util, 'nowSec').mockReturnValue(1000);
    });
    afterEach(() => { vi.restoreAllMocks(); });

    describe('listImageMetasPaged', () => {
        it('filters non-image and deleted entries, returns newest first with paging', async () => {
            const metas = [
                baseMeta({ hash: 'keep-1', updated_at: 2 }),
                baseMeta({
                    hash: 'skip-deleted',
                    updated_at: 3,
                    deleted: true,
                }),
                baseMeta({ hash: 'keep-2', updated_at: 5 }),
                baseMeta({
                    hash: 'skip-kind',
                    updated_at: 6,
                    kind: 'pdf',
                    mime_type: 'application/pdf',
                }),
                baseMeta({
                    hash: 'skip-generic-raster-mime',
                    updated_at: 7,
                    kind: 'file',
                    mime_type: 'image/png',
                }),
                baseMeta({
                    hash: 'skip-svg',
                    updated_at: 8,
                    kind: 'file',
                    mime_type: 'image/svg+xml',
                }),
                baseMeta({
                    hash: 'keep-3',
                    updated_at: 4,
                    mime_type: 'image/jpeg',
                }),
            ];
            await db.file_meta.bulkPut(metas);

            const firstPage = await listImageMetasPaged(0, 2);
            expect(firstPage.map((m) => m.hash)).toEqual(['keep-2', 'keep-3']);

            const secondPage = await listImageMetasPaged(2, 2);
            expect(secondPage.map((m) => m.hash)).toEqual(['keep-1']);
        });
    });

    describe('listAllImageMetas', () => {
        it('returns the complete active or deleted image collection', async () => {
            await db.file_meta.bulkPut([
                baseMeta({ hash: 'active-new', updated_at: 5 }),
                baseMeta({ hash: 'active-old', updated_at: 2 }),
                baseMeta({ hash: 'deleted', updated_at: 6, deleted: true }),
                baseMeta({
                    hash: 'pdf',
                    kind: 'pdf',
                    mime_type: 'application/pdf',
                }),
                baseMeta({
                    hash: 'generic-raster-mime',
                    kind: 'file',
                    mime_type: 'image/jpeg',
                }),
            ]);

            expect(
                (await listAllImageMetas()).map((item) => item.hash)
            ).toEqual(['active-new', 'active-old']);
            expect(
                (await listAllImageMetas(true)).map((item) => item.hash)
            ).toEqual(['deleted']);
        });
    });

    describe('updateFileName', () => {
        it('updates the stored name and bumps updated_at', async () => {
            const original = baseMeta({
                hash: 'rename-me',
                name: 'Old',
                updated_at: 10,
            });
            await db.file_meta.put(original);
            vi.mocked(util.nowSec).mockReturnValue(1234);

            await updateFileName('rename-me', 'New Name');

            const rows: FileMeta[] = await db.file_meta.toArray();
            expect(rows).toHaveLength(1);
            const stored = rows[0]!;
            expect(stored.name).toBe('New Name');
            expect(stored.updated_at).toBe(1234);
        });

        it('does nothing when the hash is unknown', async () => {
            await updateFileName('missing', 'Name');

            expect(await db.file_meta.toArray()).toHaveLength(0);
        });
    });
});
