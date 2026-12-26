import 'fake-indexeddb/auto';
import { Blob as NodeBlob } from 'node:buffer';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { DEFAULT_FILE_POLICY } from '~~/shared/storage/file-policy';
import { Or3DB, type ImagePreviewRow } from '../client';
import { reclaimImagePreviewBytes, trimImagePreviews } from '../image-previews';

let db: Or3DB;
beforeEach(async () => {
    vi.stubGlobal('Blob', NodeBlob);
    db = new Or3DB('preview-resilience-' + crypto.randomUUID());
    await db.open();
});
afterEach(async () => { vi.restoreAllMocks(); vi.unstubAllGlobals(); await db.delete(); });

it.each(['trim', 'reclaim'])('preserves %s eviction order when index keys are unavailable', async operation => {
    const now = Date.now();
    const preview = (hash: string, width: number, age: number, bytes = 10): ImagePreviewRow => ({
        hash, width, created_at: now - age, expires_at: now + 60_000, version: 1, bytes,
        blob: new Blob([new Uint8Array(bytes)]), source_bytes: 100, source_created_at: 1, source_type: 'image/png',
    });
    const rows = [preview('z', 160, 20), preview('a', 480, 10), preview('a', 160, 10), preview('b', 160, 10, 11),
        { ...preview('unindexed', 160, 30), version: NaN }];
    const scan = vi.spyOn(db.image_previews, 'each');
    const run = async () => {
        await db.image_previews.bulkPut(rows);
        const current = vi.fn();
        const bytes = operation === 'trim'
            ? await trimImagePreviews(db, { ...DEFAULT_FILE_POLICY, maxCacheBytes: 21 * 8 })
            : await reclaimImagePreviewBytes(db, 20, current);
        return { bytes, guards: current.mock.calls.length, kept: await db.image_previews.toCollection().primaryKeys() };
    };
    const expected = await run();
    expect(expected.kept).toEqual([['a', 480], ['b', 160], ['unindexed', 160]]);
    if (operation === 'reclaim') expect(expected).toMatchObject({ bytes: 20, guards: 2 });
    expect(scan).not.toHaveBeenCalled();

    vi.spyOn(IDBIndex.prototype, 'openKeyCursor').mockImplementation(() => { throw new Error('key cursor'); });
    expect(await run()).toEqual(expected);
    expect(scan).toHaveBeenCalledTimes(1);
});
