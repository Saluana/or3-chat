import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { S3GenerationStore } from '~~/node_modules/or3-provider-s3/dist/runtime/server/storage/s3-generations.js';
import { fixture, interruption, payload, spec } from './recovery-fixture';
import { createVersionedReclaimBatch, createVersionedUploadRecovery } from '../versioned-recovery';
import { S3_RETENTION_SECONDS } from '../retention-policy';

let f: Awaited<ReturnType<typeof fixture>>;
let store: S3GenerationStore;

beforeEach(async () => {
    store = new S3GenerationStore({ client: {} as never, bucket: 'offline', namespaceId: randomUUID(), enabled: true, cleanupEnabled: true });
    const receipt = { ...spec, namespaceId: store.namespaceId, storageId: store.storageId(spec), readyReceiptId: randomUUID() };
    vi.spyOn(store, 'allocate').mockResolvedValue(receipt);
    vi.spyOn(store, 'inspectAllocation').mockResolvedValue(receipt);
    vi.spyOn(store, 'removeGeneration').mockResolvedValue(undefined);
    vi.spyOn(store, 'removeAbandoned').mockResolvedValue(undefined);
    f = await fixture(store);
});
afterEach(async () => { await f?.dispose(); vi.restoreAllMocks(); });

async function publish() {
    await f.reserve();
    const receipt = await store.allocate(spec);
    await f.coordinator.markGenerationUploadReady({ ...f.key, ...receipt });
    await f.coordinator.publishGenerationUpload({ ...f.key, ...receipt });
}

it('resumes the durable claim after restart, preserving the original MIME and charging bytes until acknowledgement', async () => {
    await publish();
    await interruption(f, async () => { expect(store.removeGeneration).toHaveBeenCalledTimes(1); });
    const calls = vi.mocked(store.removeGeneration).mock.calls;
    expect(calls).toHaveLength(2);
    expect(calls[0]![0]).toMatchObject(spec);
    expect(calls[1]![1]).toBe(calls[0]![1]);
});
it('refuses unguarded, disabled, off-page, duplicate or shortened requests', async () => {
    await publish();
    f.materialize();
    f.trash();
    f.advance(S3_RETENTION_SECONDS + 1);
    const reclaim = createVersionedReclaimBatch(f.deps);
    for (const extra of [{ limit: 26 }, { retentionSeconds: 604800 }, { workspaceId: 'foreign' }, { generationIds: [spec.generationId, spec.generationId] }, { generationIds: [randomUUID()] }]) {
        await expect(reclaim({ ...f.input, ...extra }, f.coordinator)).rejects.toThrow();
    }
    await expect(createVersionedReclaimBatch({ ...f.deps, coordinator: f.source })(f.input, f.source)).rejects.toThrow();
    await expect(createVersionedUploadRecovery({ ...f.deps, cleanupEnabled: false })(f.bounds, f.coordinator)).rejects.toThrow();
    expect(store.removeGeneration).not.toHaveBeenCalled();
});
it('reconciles an expired reservation without issuing credentials and starts retention at readiness', async () => {
    const expires = (await f.reserve()).intent.expiresAt;
    expect((await f.recover()).examined).toBe(0);
    expect(store.allocate).not.toHaveBeenCalled();
    f.advance(S3_RETENTION_SECONDS + 400);
    expect(await f.recover()).toMatchObject({ blocked: 1 });
    expect(store.allocate).toHaveBeenCalledTimes(1);
    expect(await f.coordinator.getGenerationUpload(f.key)).toMatchObject({ state: 'ready', expiresAt: expires });
    expect(store.removeAbandoned).not.toHaveBeenCalled();
    f.advance(S3_RETENTION_SECONDS + 1);
    expect(await f.recover()).toMatchObject({ completed: 1 });
    expect(f.usage()).toEqual({ used_bytes: 0 });
});
it('keeps ambiguous reservations pending until an immutable receipt exists', async () => {
    await f.reserve();
    f.advance(S3_RETENTION_SECONDS + 400);
    vi.mocked(store.allocate).mockRejectedValueOnce(new Error('interrupted'));
    vi.mocked(store.inspectAllocation).mockResolvedValueOnce(null);
    expect(await f.recover()).toMatchObject({ pending: 1 });
    expect(store.removeAbandoned).not.toHaveBeenCalled();
    expect(f.usage()).toEqual({ used_bytes: payload.length });
});
it('keeps active and newly expired restores safe and never resumes abandonment as a normal generation deletion', async () => {
    await publish();
    f.materialize();
    f.trash();
    f.advance(S3_RETENTION_SECONDS + 1);
    const restore = { ...f.key, intentId: randomUUID() };
    await f.coordinator.reserveGenerationRestore(restore);
    expect((await f.reclaim()).blocked).toBe(1);
    f.advance(301);
    expect((await f.recover()).blocked).toBe(1);
    expect(store.removeAbandoned).not.toHaveBeenCalled();
    f.advance(S3_RETENTION_SECONDS + 1);
    vi.mocked(store.removeAbandoned).mockRejectedValueOnce(new Error('interrupted'));
    expect((await f.recover()).pending).toBe(1);
    expect((await f.reclaim()).blocked).toBe(1);
    expect(store.removeGeneration).not.toHaveBeenCalled();
    expect(f.usage()).toEqual({ used_bytes: payload.length });
    const resumed = await f.restart();
    expect((await resumed.recover()).completed).toBe(1);
    expect(resumed.usage()).toEqual({ used_bytes: 0 });
});
it('does not touch metadata that became live during a restore', async () => {
    await publish();
    f.materialize();
    f.trash();
    await f.coordinator.reserveGenerationRestore({ ...f.key, intentId: randomUUID() });
    f.database.prepare('UPDATE s_file_meta SET deleted=0 WHERE id=?').run(spec.hash);
    f.advance(S3_RETENTION_SECONDS + 400);
    expect((await f.reclaim()).blocked).toBe(1);
    expect((await f.recover()).examined).toBe(0);
    expect(store.removeGeneration).not.toHaveBeenCalled();
    expect(store.removeAbandoned).not.toHaveBeenCalled();
});
