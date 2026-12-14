import { randomUUID } from 'node:crypto';
import type { H3Event } from 'h3';
import { expect, it, vi } from 'vitest';
import { S3GenerationStore } from '~~/node_modules/or3-provider-s3/dist/runtime/server/storage/s3-generations.js';
import { createVersionedStorageAdapter } from '../versioned-adapter';
import { fixture, spec } from './recovery-fixture';

vi.mock('../../../auth/session', () => ({
    resolveSessionContext: () => ({
        authenticated: true, role: 'owner', user: { id: 'owner' }, workspace: { id: 'workspace' },
    }),
}));

it('reopens an interrupted installed S3 reservation and restores the same verified target without a second charge', async () => {
    const event = {} as H3Event;
    const store = new S3GenerationStore({ client: {} as never, bucket: 'offline', namespaceId: randomUUID(), enabled: true, cleanupEnabled: true });
    const receipt = { ...spec, namespaceId: store.namespaceId, storageId: store.storageId(spec), readyReceiptId: randomUUID() };
    const grant = { url: 'conditional', headers: { 'if-none-match': '*' } };
    vi.spyOn(store, 'allocate').mockResolvedValue(receipt);
    vi.spyOn(store, 'presignUpload').mockResolvedValue(grant);
    vi.spyOn(store, 'verifyPublication').mockResolvedValue({ ...receipt, versionId: 'immutable' });
    const f = await fixture(store);
    try {
        const { workspaceId, sizeBytes, mimeType, hash } = spec;
        const request = { workspaceId, sizeBytes, mimeType, hash, workspaceQuotaBytes: sizeBytes };
        const first = createVersionedStorageAdapter(f.deps);
        await expect(first.presignUpload(event, { ...request, workspaceQuotaBytes: sizeBytes - 1 }))
            .rejects.toMatchObject({ statusCode: 413, data: { code: 'storage_quota_exceeded' } });
        expect(store.allocate).not.toHaveBeenCalled();
        await f.reserve();
        const reopened = await f.restart();
        const adapter = createVersionedStorageAdapter(reopened.deps);
        const { storageId, intentId } = f.key;
        await expect(adapter.presignUpload(event, request)).resolves.toMatchObject({ ...grant, method: 'PUT', storageId, intentId });
        await adapter.commit!(event, { workspace_id: workspaceId, hash, storage_id: storageId, storage_provider_id: 's3',
            intent_id: intentId, size_bytes: sizeBytes, mime_type: mimeType });
        const reused = { reused: true, url: '', storageId };
        await expect(adapter.presignUpload(event, request)).resolves.toMatchObject(reused);
        reopened.materialize();
        reopened.trash();
        vi.mocked(reopened.deps.sync.queryCanonicalStorage!).mockResolvedValue({ items: [], hasMore: false });
        const restore = { ...request, expectedStorageId: storageId };
        await expect(adapter.presignUpload(event, restore)).resolves.toMatchObject({ ...reused, intentId: expect.any(String) });
        await expect(adapter.presignUpload(event, restore)).resolves.toMatchObject(reused);
        expect(reopened.usage()).toEqual({ used_bytes: sizeBytes });
        expect(store.presignUpload).toHaveBeenCalledTimes(1);
    } finally {
        await f.dispose();
        vi.restoreAllMocks();
    }
});
