import 'fake-indexeddb/auto';
import { Blob as NodeBlob } from 'node:buffer';
import Dexie from 'dexie';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { evictWorkspaceDb, getDb, Or3DB, setActiveWorkspaceDb } from '../client';
import { readImagePreview, reclaimImagePreviewBytes, saveImagePreview, trimImagePreviews } from '../image-previews';
import { allowThumbnailDownload, imagePreview, warmSelectedImage } from '~/utils/files/image-previews';
import { captureImageOwner, offerImageOriginal, readImageOriginal } from '~/utils/files/image-originals';
import { streamWorkspaceExportToWritable } from '~/utils/workspace-backup-stream';
import { clearPrivateCaches } from '~/utils/private-cache-reset';
import { DEFAULT_FILE_POLICY } from '~~/shared/storage/file-policy';
import type { FileMeta } from '../schema';

const auth = vi.hoisted(() => ({ user: 'one', cloud: false }));
vi.mock('~/composables/auth/useLocalWorkspaceSession', () => ({
    getLocalWorkspaceSession: () => ({ authenticated: true, user: { id: auth.user } }),
}));
vi.mock('~/core/storage/file-policy', async importOriginal => ({
    ...await importOriginal<typeof import('~/core/storage/file-policy')>(),
    isCloudFileStorageConfigured: () => auth.cloud,
}));

const hash = 'sha256:' + 'a'.repeat(64);
const jpeg = (n: number) => new Blob([new Uint8Array([255, 216, 255]), new Uint8Array(n - 3)], { type: 'image/jpeg' });
const meta: FileMeta = {
    hash, kind: 'image', mime_type: 'image/jpeg', name: 'photo', created_at: 1000, updated_at: 1000,
    size_bytes: 8192, storage_id: 'object', storage_provider_id: 'fs', ref_count: 1, deleted: false, clock: 1,
};
let db: Or3DB;
let id: string;
let original: Blob;
const current = () => true;
const encode = vi.fn(async () => jpeg(120));
const decode = vi.fn(async () => ({ width: 1800, height: 2100, close() {} }));

beforeEach(async () => {
    auth.cloud = false;
    auth.user = 'one';
    id = 'previews-' + crypto.randomUUID();
    vi.stubGlobal('Blob', NodeBlob);
    vi.stubGlobal('createImageBitmap', decode);
    vi.stubGlobal('OffscreenCanvas', class {
        getContext() { return { drawImage() {} }; }
        convertToBlob = encode;
    });
    db = setActiveWorkspaceDb(id);
    await db.open();
    await db.file_meta.put(meta);
    original = jpeg(meta.size_bytes);
});
afterEach(async () => {
    setActiveWorkspaceDb(null);
    evictWorkspaceDb(id);
    await Dexie.delete(db.name);
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    vi.clearAllMocks();
});

describe('local image derivatives', () => {
    it('reuses a larger variant even for a saved-only row without extending retention or fetching bytes', async () => {
        await saveImagePreview(db, meta, 960, jpeg(450), current);
        await saveImagePreview(db, meta, 480, jpeg(240), current);
        const load = vi.fn();
        const before = await db.image_previews.get([hash, 480]);
        expect((await imagePreview(hash, 160, load, { savedOnly: true }))?.size).toBe(240);
        expect((await imagePreview(hash, 160, load))?.size).toBe(240);
        expect(load).not.toHaveBeenCalled();
        expect(await db.image_previews.count()).toBe(2);
        expect((await db.image_previews.get([hash, 480]))?.expires_at).toBe(before?.expires_at);
    });

    it('only allows bounded visible thumbnails to download on an ordinary online connection', () => {
        vi.stubGlobal('navigator', { onLine: true });
        expect(allowThumbnailDownload(4096)).toBe(true);
        expect(allowThumbnailDownload(12 * 1024 * 1024)).toBe(false);
        vi.stubGlobal('navigator', { onLine: true, connection: { saveData: true } });
        expect(allowThumbnailDownload(4096)).toBe(false);
        vi.stubGlobal('navigator', { onLine: false });
        expect(allowThumbnailDownload(4096)).toBe(false);
    });

    it('rejects cached pixels from a different file incarnation even when cleanup was missed', async () => {
        await saveImagePreview(db, meta, 160, jpeg(120), current);
        for (const change of [{ source_storage_id: 'old' }, { source_provider_id: 'other' }, { source_created_at: 0 }]) {
            await db.image_previews.update([hash, 160], change);
            expect((await readImagePreview(db, hash, 160)).blob).toBeUndefined();
            await saveImagePreview(db, meta, 160, jpeg(120), current);
        }
    });

    it('makes room for an original only from disposable previews in the current workspace', async () => {
        await db.file_blobs.put({ hash, blob: original });
        await saveImagePreview(db, meta, 160, jpeg(120), current);
        await saveImagePreview(db, meta, 480, jpeg(200), current);
        expect(await reclaimImagePreviewBytes(db, 400, current)).toBe(0);
        expect(await db.image_previews.count()).toBe(2);
        await expect(reclaimImagePreviewBytes(db, 100, () => { throw new Error('switched'); })).rejects.toThrow('switched');
        expect(await db.image_previews.count()).toBe(2);
        expect(await reclaimImagePreviewBytes(db, 100, current)).toBeGreaterThanOrEqual(100);
        expect(await db.image_previews.count()).toBe(1);
        expect((await db.file_blobs.get(hash))?.blob.size).toBe(original.size);
        expect(await db.pending_ops.count()).toBe(0);
    });

    it('keeps previews offline after original eviction and a cold database open, without touching the original', async () => {
        await db.file_blobs.put({ hash, blob: original });
        const load = vi.fn(async () => original);
        expect((await imagePreview(hash, 960, load))?.size).toBe(120);
        expect((await db.file_blobs.get(hash))?.blob.size).toBe(8192);
        await db.file_blobs.delete(hash);
        setActiveWorkspaceDb(null);
        evictWorkspaceDb(id);
        db = setActiveWorkspaceDb(id);
        await db.open();
        expect((await imagePreview(hash, 960, load))?.size).toBe(120);
        expect(load).toHaveBeenCalledOnce();
        expect(decode).toHaveBeenCalledOnce();
        expect(await db.file_blobs.count()).toBe(0);
    });

    it('ignores a decode finished after logout even if the same offline database is retained', async () => {
        let finish!: (image: Blob) => void;
        encode.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
        const pending = imagePreview(hash, 480, async () => original);
        await vi.waitFor(() => expect(encode).toHaveBeenCalledOnce());
        clearPrivateCaches();
        finish(jpeg(120));
        expect(await pending).toBeUndefined();
        expect(await db.image_previews.count()).toBe(0);
        expect(await db.file_meta.get(hash)).toBeDefined();
    });

    it('warms the selected file and lets a viewer use exact bytes before the server sees the metadata', async () => {
        const remote = vi.fn(async () => undefined);
        warmSelectedImage(db, meta, original, true);
        await vi.waitFor(async () => expect(await db.image_previews.count()).toBe(1));
        expect((await imagePreview(hash, 960, remote))?.size).toBe(120);
        expect(await readImageOriginal(hash, remote)).toBe(original);
        expect(remote).not.toHaveBeenCalled();
        expect(await db.file_blobs.count()).toBe(0);
        expect(await db.pending_ops.count()).toBe(0);
        expect(await db.image_previews.count()).toBe(2);
        auth.user = 'two';
        expect(await readImageOriginal(hash, remote)).toBeUndefined();
        expect(remote).toHaveBeenCalledOnce();
    });

    it('never persists the original, a fake larger replacement, an unverified cloud copy or an expired variant', async () => {
        await saveImagePreview(db, meta, 160, original, current);
        await saveImagePreview(db, meta, 160, jpeg(8200), current);
        auth.cloud = true;
        await saveImagePreview(db, meta, 160, jpeg(100), current);
        expect(await db.image_previews.count()).toBe(0);
        auth.cloud = false;
        await saveImagePreview(db, meta, 160, jpeg(100), current);
        await db.image_previews.update([hash, 160], { expires_at: Date.now() - 1 });
        expect((await readImagePreview(db, hash, 160)).blob).toBeUndefined();
        await trimImagePreviews(db, DEFAULT_FILE_POLICY);
        expect(await db.image_previews.count()).toBe(0);
    });

    it('shares a resize while one caller cancels and tolerates a quota failure', async () => {
        let resolve!: (image: Blob) => void;
        encode.mockImplementationOnce(() => new Promise<Blob>(finish => { resolve = finish; }));
        const controller = new AbortController();
        const first = imagePreview(hash, 480, async () => original, { signal: controller.signal });
        const second = imagePreview(hash, 480, async () => original);
        await vi.waitFor(() => expect(encode).toHaveBeenCalledOnce());
        controller.abort();
        resolve(jpeg(96));
        expect(await first).toBeUndefined();
        expect((await second)?.size).toBe(96);
        expect(decode).toHaveBeenCalledOnce();
        vi.spyOn(db.image_previews, 'put').mockRejectedValue(new DOMException('Full', 'QuotaExceededError'));
        expect((await imagePreview(hash, 960, async () => original))?.size).toBe(120);
        expect(await db.image_previews.count()).toBe(1);
    });

    it('preserves entries on rollback, clears derivatives and recency on trash and refuses stale writes', async () => {
        await saveImagePreview(db, meta, 480, jpeg(98), current);
        await db.file_cache_access.put({ hash, last_used_at: 100 });
        await expect(db.transaction('rw', db.file_meta, async () => {
            await db.file_meta.delete(hash);
            throw new Error('abort');
        })).rejects.toThrow('abort');
        expect(await db.image_previews.count()).toBe(1);
        await db.file_meta.update(hash, { name: 'renamed.jpg' });
        expect((await readImagePreview(db, hash, 480)).blob?.size).toBe(98);
        await db.file_meta.update(hash, { deleted: true });
        await saveImagePreview(db, meta, 160, jpeg(80), current);
        await vi.waitFor(async () => expect(await db.image_previews.count()).toBe(0));
        expect(await db.file_cache_access.count()).toBe(0);
        const load = vi.fn(async () => original);
        expect(await imagePreview(hash, 160, load)).toBeUndefined();
        expect(load).not.toHaveBeenCalled();
    });

    it('honors reduced budgets and disablement without evicting original bytes', async () => {
        await db.file_blobs.put({ hash, blob: original });
        await saveImagePreview(db, meta, 480, jpeg(110), current);
        await saveImagePreview(db, meta, 160, jpeg(100), current);
        await trimImagePreviews(db, { ...DEFAULT_FILE_POLICY, maxCacheBytes: 1000, maxCachedFileBytes: 1000 });
        expect(await db.image_previews.count()).toBe(1);
        await trimImagePreviews(db, { ...DEFAULT_FILE_POLICY, maxCachedFileBytes: 0 });
        expect(await db.image_previews.count()).toBe(0);
        expect((await db.file_blobs.get(hash))?.blob.size).toBe(original.size);
    });

    it('drops late results and handles after an A to B to A switch', async () => {
        let release!: (blob: Blob) => void;
        const load = vi.fn(() => new Promise<Blob>(resolve => { release = resolve; }));
        const pending = imagePreview(hash, 960, load);
        await vi.waitFor(() => expect(load).toHaveBeenCalledOnce());
        offerImageOriginal(captureImageOwner(), meta, original);
        setActiveWorkspaceDb(id + '-other');
        setActiveWorkspaceDb(id);
        evictWorkspaceDb(id + '-other');
        release(original);
        expect(await pending).toBeUndefined();
        expect(getDb()).toBe(db);
        expect(await db.image_previews.count()).toBe(0);
        expect(await readImageOriginal(hash, async () => undefined)).toBeUndefined();
    });

    it('excludes both derived tables from portable backups', async () => {
        await saveImagePreview(db, meta, 480, jpeg(94), current);
        await db.file_cache_access.put({ hash, last_used_at: Date.now() });
        const chunks: Uint8Array[] = [];
        await streamWorkspaceExportToWritable({ db, writable: new WritableStream<Uint8Array>({
            write(chunk) { chunks.push(chunk); },
        }).getWriter() });
        const backup = new TextDecoder().decode(chunks[0]);
        expect(backup).toContain('file_meta');
        expect(backup).not.toContain('image_previews');
        expect(backup).not.toContain('file_cache_access');
    });

    it('adds empty derived stores to a v34 database in place without copying or classifying legacy originals', async () => {
        const name = id + '-legacy';
        const legacy = new Dexie(name);
        const existing = db.tables.filter(table => !['current_image_previews', 'current_file_cache_access'].includes(table.name));
        legacy.version(34).stores(Object.fromEntries(existing.map(table => [table.name,
            [table.schema.primKey.src, ...table.schema.indexes.map(index => index.src)].join(',')])));
        await legacy.table('current_file_blobs').put({ hash, blob: original });
        await legacy.table('current_file_meta').put(meta);
        legacy.close();
        const upgraded = new Or3DB(name);
        try {
            await upgraded.open();
            expect(await upgraded.image_previews.count()).toBe(0);
            expect(await upgraded.file_cache_access.count()).toBe(0);
            expect(await upgraded.file_meta.get(hash)).toMatchObject(meta);
            const row = await upgraded.file_blobs.get(hash);
            expect(row?.blob.size).toBe(original.size);
            expect(row?.cache_accessed_at).toBeUndefined();
        } finally { await upgraded.delete(); }
    });
});
