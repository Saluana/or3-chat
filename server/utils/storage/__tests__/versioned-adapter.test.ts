import { DatabaseSync } from 'node:sqlite';
import type { H3Event } from 'h3';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createVersionedStorageAdapter } from '../versioned-adapter';
import type { VersionedStorageDependencies } from '../../../../packages/versioned-storage/runtime/server/versioned-runtime';

const access = vi.hoisted(() => vi.fn());
vi.mock('../workspace-access', () => ({ requireStorageWorkspaceAccess: access }));
vi.mock('../../../auth/session', () => ({
    resolveSessionContext: () => ({
        authenticated: true, role: 'owner', user: { id: 'owner' }, workspace: { id: 'ws' },
    }),
}));

const event = {} as H3Event;
const hash = 'a'.repeat(64);
const request = { workspaceId: 'ws', hash, sizeBytes: 10, mimeType: 'text/plain' };
const storageId = 'prefix/or3-generations-v1/ns/ws/gen/' + hash;
const receipt = { readyReceiptId: 'receipt' };
const reused = { url: '', reused: true, storageId };
const databases: DatabaseSync[] = [];
afterEach(() => {
    databases.splice(0).forEach(db => db.close());
    vi.unstubAllGlobals();
    access.mockReset();
});

// Exercise the host's actual lookup SQL. The coordinator and network boundary
// are controlled here to inject races that would be unpredictable with S3.
function fixture(state?: string, cleanupEnabled = false) {
    const raw = new DatabaseSync(':memory:');
    databases.push(raw);
    raw.exec(`
        CREATE TABLE storage_object_heads(workspace_id, hash, generation_id);
        CREATE TABLE storage_object_generations(workspace_id, hash, generation_id, storage_provider_id, storage_id, size_bytes, state);
        CREATE TABLE storage_generation_uploads(workspace_id, hash, generation_id, storage_provider_id, storage_id, size_bytes, state, purpose, intent_id, namespace_id, mime_type, ready_receipt_id);
    `);
    const now = Math.floor(Date.now() / 1000);
    const intent = { ...request, storageId, namespaceId: 'ns', storageProviderId: 's3', intentId: 'intent', generationId: 'gen',
        state, purpose: 'upload', ...receipt, createdAt: now - 2, expiresAt: now + 200 };
    if (state) {
        raw.prepare("INSERT INTO storage_generation_uploads VALUES('ws', ?, 'gen', 's3', ?, 10, ?, 'upload','intent','ns','text/plain','receipt')")
            .run(hash, storageId, state);
        if (!['reserved', 'ready'].includes(state)) {
            raw.prepare("INSERT INTO storage_object_heads VALUES('ws', ?, 'gen')").run(hash);
            raw.prepare("INSERT INTO storage_object_generations VALUES('ws', ?, 'gen', 's3', ?, 10, 'verified')").run(hash, storageId);
        }
    }
    const live = { ...request, storageId, kind: 'metadata' };
    const queryCanonicalStorage = vi.fn().mockResolvedValue({ items: [live] });
    const legacy = { id: 's3', templateMedia: {}, presignUpload: vi.fn(), presignDownload: vi.fn(), commit: vi.fn() };
    const gateway = {
        adapter: { id: 's3', presignUpload: vi.fn(), presignDownload: vi.fn().mockResolvedValue({ url: 'managed' }), commit: vi.fn() },
        reserveRestore: vi.fn().mockResolvedValue({ intentId: 'restore' }),
    };
    const store = {
        namespaceId: 'ns', storageId: () => storageId,
        allocate: vi.fn().mockResolvedValue(receipt), verifyPublication: vi.fn().mockResolvedValue(receipt),
        presignUpload: vi.fn().mockResolvedValue({ url: 'signed', headers: { 'if-none-match': '*' } }),
        presignDownload: vi.fn().mockResolvedValue('https://invalid.example/signed'),
    };
    const coordinator = {
        storageProviderId: 's3', retainedGenerationQuotaVersion: 1,
        getGeneration: vi.fn().mockResolvedValue({ ...live, state: 'verified' }),
        getGenerationUpload: vi.fn().mockResolvedValue(intent),
        markGenerationUploadReady: vi.fn().mockImplementation(() => {
            intent.state = 'ready';
            return { intent };
        }),
    };
    const adapter = createVersionedStorageAdapter({
        getRawDb: () => raw, coordinator, sync: { id: 'sqlite', queryCanonicalStorage },
        legacy, gateway, store, namespaceId: 'ns', maxUploadBytes: 100, uploadLifetimeSeconds: 300, cleanupEnabled,
    } as unknown as VersionedStorageDependencies);
    return { adapter, intent, raw, gateway, legacy, store, coordinator, queryCanonicalStorage, live };
}

describe('versioned S3 adapter', () => {
    it('normalizes hashes and MIME, forwards hard quota, rejects unsupported writes and hides private failures', async () => {
        const { adapter, gateway, legacy } = fixture();
        await adapter.presignUpload(event, { ...request, hash: hash.toUpperCase(), mimeType: 'Text/Plain; charset=utf-8', workspaceQuotaBytes: 11 });
        expect(gateway.adapter.presignUpload).toHaveBeenCalledWith(event, { ...request, hash: 'sha256:' + hash, workspaceQuotaBytes: 11 });
        for (const bad of [{ hash: 'md5:' + hash.slice(32) }, { mimeType: 'x' }, { sizeBytes: 101 }, { workspaceId: 'other' }, { expectedStorageId: storageId }]) {
            await expect(adapter.presignUpload(event, { ...request, ...bad })).rejects.toMatchObject({ statusCode: expect.any(Number) as unknown });
        }
        expect(gateway.adapter.presignUpload).toHaveBeenCalledTimes(1);
        for (const [message, statusCode] of [['Storage generation cannot adopt legacy retained bytes', 409], ['Workspace storage quota exceeded', 413], ['private SDK body', 503]] as const) {
            gateway.adapter.presignUpload.mockRejectedValueOnce(new Error(message));
            await expect(adapter.presignUpload(event, request)).rejects.toMatchObject({ statusCode, statusMessage: expect.not.stringContaining('private') as unknown,
                ...(statusCode === 413 ? { data: { code: 'storage_quota_exceeded' } } : {}) });
        }
        expect(legacy.presignUpload).not.toHaveBeenCalled();
        expect(adapter.templateMedia).toBe(legacy.templateMedia);
        expect(adapter.externalStorageGenerations?.recoverUploads).toBeUndefined();
        expect(fixture(undefined, true).adapter.externalStorageGenerations?.recoverUploads).toBeTypeOf('function');
    });

    it.each(['reserved', 'ready'])('resumes %s for its owner only, without extending the hold', async state => {
        const { adapter, coordinator, gateway, intent, store } = fixture(state);
        coordinator.getGenerationUpload.mockResolvedValueOnce(null);
        await expect(adapter.presignUpload(event, request)).rejects.toMatchObject({ statusCode: 409 });
        expect(store.allocate).not.toHaveBeenCalled();
        const signed = await adapter.presignUpload(event, request);
        expect(signed).toMatchObject({ method: 'PUT', storageId, url: 'signed', intentId: 'intent',
            expiresAt: intent.expiresAt * 1000, headers: { 'if-none-match': '*' } });
        expect(store.presignUpload.mock.calls[0]![1]).toBeLessThanOrEqual(200);
        intent.expiresAt = 1;
        await expect(adapter.presignUpload(event, request)).rejects.toMatchObject({ statusCode: 409 });
        expect(gateway.adapter.presignUpload).not.toHaveBeenCalled();
    });

    it.each(['published_pending_metadata', 'materialized'])('verifies %s before skipping the transfer', async state => {
        const { adapter, gateway, store, raw } = fixture(state);
        await expect(adapter.presignUpload(event, request)).resolves.toEqual(reused);
        expect(store.verifyPublication).toHaveBeenCalledTimes(1);
        expect(gateway.adapter.presignUpload).not.toHaveBeenCalled();
        await expect(adapter.presignUpload(event, { ...request, mimeType: 'text/html' })).rejects.toMatchObject({ statusCode: 409 });
        store.verifyPublication.mockResolvedValueOnce({ readyReceiptId: 'changed' });
        await expect(adapter.presignUpload(event, request)).rejects.toMatchObject({ statusCode: 409 });
        store.verifyPublication.mockImplementationOnce(() => {
            raw.exec("UPDATE storage_object_generations SET state='claimed'");
            return receipt;
        });
        await expect(adapter.presignUpload(event, request)).rejects.toMatchObject({ statusCode: 409 });
    });

    it('requires the exact old target and a verified restore reservation for a retained hash', async () => {
        const { adapter, gateway, queryCanonicalStorage } = fixture('materialized');
        queryCanonicalStorage.mockResolvedValue({ items: [] });
        for (const expectedStorageId of [undefined, 'other']) {
            await expect(adapter.presignUpload(event, { ...request, expectedStorageId })).rejects.toMatchObject({ statusCode: 409 });
        }
        expect(gateway.reserveRestore).not.toHaveBeenCalled();
        await expect(adapter.presignUpload(event, { ...request, expectedStorageId: storageId, workspaceQuotaBytes: 20 }))
            .resolves.toEqual({ ...reused, intentId: 'restore' });
        expect(gateway.reserveRestore).toHaveBeenCalledWith(event, expect.objectContaining({ storageId, workspaceQuotaBytes: 20 }));
        expect(gateway.adapter.presignUpload).not.toHaveBeenCalled();
    });

    it('distinguishes a missing PUT from a temporary verification failure', async () => {
        const { adapter, gateway } = fixture();
        const body = { storage_id: storageId, hash, mime_type: 'text/plain' };
        gateway.adapter.commit.mockRejectedValueOnce({ code: 'ERR_GENERATION_BYTES_MISSING' })
            .mockRejectedValueOnce(new Error('Generation bytes are missing'))
            .mockRejectedValueOnce(new Error('Provider offline'));
        await expect(adapter.commit!(event, body)).rejects.toMatchObject({ statusCode: 404 });
        await expect(adapter.commit!(event, body)).rejects.toMatchObject({ statusCode: 404 });
        await expect(adapter.commit!(event, body)).rejects.toMatchObject({ statusCode: 503 });
    });

    it('delegates managed commits with normalized MIME, never a mutable-path commit', async () => {
        const { adapter, gateway, legacy } = fixture();
        const body = { storage_id: storageId, hash, mime_type: 'TEXT/PLAIN' };
        await adapter.commit!(event, body);
        expect(gateway.adapter.commit).toHaveBeenCalledWith(event, { ...body, hash: 'sha256:' + hash, mime_type: 'text/plain' });
        await expect(adapter.commit!(event, { ...body, storage_id: 'ws/' + hash })).rejects.toMatchObject({ statusCode: 409 });
        expect(legacy.commit).not.toHaveBeenCalled();
    });

    it('permits only canonical reads, blocking namespace drift and legacy substitution', async () => {
        const { adapter, raw, queryCanonicalStorage, legacy, live } = fixture('materialized');
        await expect(adapter.presignDownload(event, request)).resolves.toEqual({ url: 'managed' });
        await expect(adapter.presignDownload(event, { ...request, storageId: 'other' })).rejects.toMatchObject({ statusCode: 404 });
        raw.exec("UPDATE storage_generation_uploads SET namespace_id='foreign'");
        await expect(adapter.presignDownload(event, request)).rejects.toMatchObject({ statusCode: 409 });
        queryCanonicalStorage.mockResolvedValue({ items: [{ ...live, storageId: 'legacy' }] });
        await expect(adapter.presignDownload(event, request)).rejects.toMatchObject({ statusCode: 409 });
        expect(legacy.presignDownload).not.toHaveBeenCalled();
        const mixed = fixture();
        mixed.queryCanonicalStorage.mockResolvedValue({ items: [{ ...live, storageId: 'legacy' }] });
        await mixed.adapter.presignDownload(event, request);
        expect(mixed.legacy.presignDownload).toHaveBeenCalledWith(event, { ...request, storageId: 'legacy' });
    });

    it('passes the archive read signal through to S3', async () => {
        const { adapter } = fixture('materialized');
        const signal = new AbortController().signal;
        vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('test')));
        const response = await adapter.readBackupFile!(event, { ...request, storageId, signal });
        expect(fetch).toHaveBeenCalledWith(expect.anything(), { redirect: 'error', signal });
        expect(await response.text()).toBe('test');
    });

    it('rechecks access and cancels retained backup response on revocation', async () => {
        const { adapter } = fixture('materialized');
        const response = new Response('test');
        vi.stubGlobal('fetch', vi.fn().mockResolvedValue(response));
        access.mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error('membership lost'));
        await expect(adapter.readBackupFile!(event, { ...request, storageId })).rejects.toMatchObject({ statusCode: 503 });
        expect(response.bodyUsed).toBe(true);
    });
});
