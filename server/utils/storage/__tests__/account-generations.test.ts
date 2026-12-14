import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { S3GenerationStore } from '~~/node_modules/or3-provider-s3/dist/runtime/server/storage/s3-generations.js';
import { fixture, spec, payload } from './recovery-fixture';
import { eraseAccountGenerationBatch } from '../account-generations';

let f: Awaited<ReturnType<typeof fixture>>;
let store: S3GenerationStore;
const start = Math.floor(Date.now() / 1000);
const input = () => ({ workspaceId: spec.workspaceId, fencedAt: start - 2000, deps: f.deps, assertFenced: () => true });
beforeEach(async () => {
    store = new S3GenerationStore({ client: {} as never, bucket: 'offline', namespaceId: randomUUID(), enabled: true, cleanupEnabled: true });
    const receipt = { ...spec, namespaceId: store.namespaceId, storageId: store.storageId(spec), readyReceiptId: randomUUID() };
    vi.spyOn(store, 'allocate').mockResolvedValue(receipt);
    vi.spyOn(store, 'presignUpload').mockRejectedValue(new Error('must never sign'));
    vi.spyOn(store, 'removeGeneration').mockResolvedValue(undefined);
    vi.spyOn(store, 'removeAbandoned').mockResolvedValue(undefined);
    f = await fixture(store);
    // Explicit closure must not depend on maintenance allowlists or enable
    // maintenance for this or any other workspace.
    vi.stubEnv('OR3_STORAGE_RETENTION_WORKSPACES', '');
    vi.stubEnv('OR3_STORAGE_S3_GENERATION_CLEANUP_ENABLED', 'false');
});
afterEach(async () => { await f?.dispose(); vi.restoreAllMocks(); });

async function publish() {
    await f.reserve();
    const receipt = await store.allocate(spec);
    await f.coordinator.markGenerationUploadReady({ ...f.key, ...receipt });
    await f.coordinator.publishGenerationUpload({ ...f.key, ...receipt });
}
function advance() {
    f.advance(400);
    vi.spyOn(Date, 'now').mockReturnValue((start + 400) * 1000);
}

it('uses only the explicit fenced scope and leaves live files and unrelated workspaces untouched', async () => {
    await publish();
    f.materialize();
    expect(await eraseAccountGenerationBatch({ ...input(), workspaceId: 'other' })).toEqual({ state: 'complete' });
    expect(await eraseAccountGenerationBatch({ ...input(), fencedAt: start })).toEqual({ state: 'waiting' });
    for (const options of [{ ...input(), assertFenced: () => false }, { ...input(), deps: { ...f.deps, coordinator: f.source } },
        { ...input(), deps: { ...f.deps, namespaceId: randomUUID() } }, { ...input(), deps: { ...f.deps, cleanupEnabled: false } }]) {
        await expect(eraseAccountGenerationBatch(options)).rejects.toThrow();
    }
    expect(await eraseAccountGenerationBatch(input())).toEqual({ state: 'pending' });
    expect(store.removeGeneration).not.toHaveBeenCalled();
    expect(f.usage()).toEqual({ used_bytes: payload.length });
});
it('resumes the original deletion claim after lost acknowledgment and releases the charge once', async () => {
    await publish();
    f.materialize();
    f.database.prepare('DELETE FROM s_file_meta WHERE workspace_id=?').run(spec.workspaceId);
    vi.spyOn(f.source, 'completeDeletion').mockRejectedValueOnce(new Error('lost'));
    await expect(eraseAccountGenerationBatch(input())).rejects.toThrow('lost');
    expect(f.usage()).toEqual({ used_bytes: payload.length });
    f = await f.restart();
    expect(await eraseAccountGenerationBatch(input())).toEqual({ state: 'complete' });
    expect(await eraseAccountGenerationBatch(input())).toEqual({ state: 'complete' });
    const calls = vi.mocked(store.removeGeneration).mock.calls;
    expect(calls).toHaveLength(2);
    expect(calls[0]![1]).toBe(calls[1]![1]);
    expect(f.usage()).toEqual({ used_bytes: 0 });
    f.journal.verify();
});
it.each(['reserved', 'ready', 'published', 'restore'])('recovers expired %s with the abandonment protocol, preserving active holds', async status => {
    if (status === 'published' || status === 'restore') {
        await publish();
        if (status === 'restore') {
            f.materialize();
            f.trash();
            await f.coordinator.reserveGenerationRestore({ ...f.key, intentId: randomUUID() });
        }
    } else {
        await f.reserve();
        if (status === 'ready') await f.coordinator.markGenerationUploadReady({ ...f.key, ...await store.allocate(spec) });
    }
    expect(await eraseAccountGenerationBatch(input())).toEqual({ state: 'pending' });
    expect(store.removeAbandoned).not.toHaveBeenCalled();
    expect(store.removeGeneration).not.toHaveBeenCalled();
    advance();
    vi.spyOn(f.source, 'completeGenerationUploadAbandonment').mockRejectedValueOnce(new Error('lost'));
    await expect(eraseAccountGenerationBatch(input())).rejects.toThrow('lost');
    expect(f.usage()).toEqual({ used_bytes: payload.length });
    f = await f.restart();
    expect(await eraseAccountGenerationBatch(input())).toEqual({ state: 'complete' });
    expect(await eraseAccountGenerationBatch(input())).toEqual({ state: 'complete' });
    const calls = vi.mocked(store.removeAbandoned).mock.calls;
    expect(calls).toHaveLength(2);
    expect(calls[0]![1].claimId).toBe(calls[1]![1].claimId);
    expect(store.removeGeneration).not.toHaveBeenCalled();
    expect(store.presignUpload).not.toHaveBeenCalled();
    expect(f.usage()).toEqual({ used_bytes: 0 });
    f.journal.verify();
});
it('cannot continue on a revoked fence while reconciling a reservation', async () => {
    await f.reserve();
    advance();
    let fenced = true;
    const ready = await store.allocate(spec);
    vi.mocked(store.allocate).mockImplementationOnce(async () => { fenced = false; return ready; });
    await expect(eraseAccountGenerationBatch({ ...input(), assertFenced: () => fenced })).rejects.toThrow();
    expect(store.removeAbandoned).not.toHaveBeenCalled();
    expect(f.usage()).toEqual({ used_bytes: payload.length });
});
