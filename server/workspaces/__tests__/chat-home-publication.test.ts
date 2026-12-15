// @vitest-environment node
import { beforeEach, expect, it, vi } from 'vitest';
import type { H3Event } from 'h3';
import { writeWorkspaceHome } from '../chat-home';

const { get, compareAndSet, put, remove } = vi.hoisted(() => ({
    get: vi.fn(), compareAndSet: vi.fn(), put: vi.fn(), remove: vi.fn(),
}));
vi.mock('../../admin/stores/registry', () => ({ getWorkspaceSettingsStore: () => ({ get, compareAndSet }) }));
vi.mock('../../storage/gateway/registry', () => ({
    getActiveStorageGatewayAdapter: () => ({ id: 'fixture', templateMedia: { put, remove } }),
}));
vi.mock('../../auth/can', () => ({ can: vi.fn() }));
vi.mock('../../utils/storage/is-storage-enabled', () => ({ isStorageEnabled: () => true }));

const assetId = crypto.randomUUID();
const block = { kind: 'generated' as const, title: 'Test', id: crypto.randomUUID(), fields: [], assetId };
function publish() {
    return writeWorkspaceHome({} as H3Event, {
        workspaceId: 'test', revision: 0,
        layout: { version: 1, rows: [{ id: 'row', columns: 1, cells: [{ id: 'cell', span: 1, blocks: [block] }] }] },
        uploads: [{ id: assetId, data: 'data:text/plain;base64,' + Buffer.from('<p>Test</p>').toString('base64') }],
    });
}
beforeEach(() => {
    vi.resetAllMocks();
    get.mockResolvedValue(null);
    put.mockResolvedValue('staged');
});
it.each(['exception', 'retry'])('recognizes a committed write after a lost acknowledgement (%s)', async mode => {
    compareAndSet.mockImplementation(async (_workspace, _key, _raw, value) => {
        get.mockResolvedValue(value);
        if (mode === 'exception') throw Error('lost response');
        return false;
    });
    await expect(publish()).resolves.toMatchObject({ revision: 1 });
    expect(remove).not.toHaveBeenCalled();
});
it('keeps the staged object if a newer layout uses it', async () => {
    compareAndSet.mockImplementation(async (_workspace, _key, _raw, value) => {
        get.mockResolvedValue(JSON.stringify({ ...JSON.parse(value), revision: 2 }));
        return false;
    });
    await expect(publish()).rejects.toMatchObject({ statusCode: 409 });
    expect(remove).not.toHaveBeenCalled();
});
it('cleans up a rejected upload but never deletes an uncertain write', async () => {
    compareAndSet.mockResolvedValue(false);
    await expect(publish()).rejects.toMatchObject({ statusCode: 409 });
    expect(remove).toHaveBeenCalledWith('staged');
    remove.mockClear();
    compareAndSet.mockRejectedValue(Error('timeout'));
    await expect(publish()).rejects.toThrow('timeout');
    expect(remove).not.toHaveBeenCalled();
});
