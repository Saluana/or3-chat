// @vitest-environment node
import { beforeEach, expect, it, vi } from 'vitest';
import type { H3Event } from 'h3';
import { WorkspaceHomeLayoutSchema } from '~~/shared/workspace-chat-home/schema';
import { writeWorkspaceHome } from '../chat-home';

const { get, compareAndSet, put, remove, authorize } = vi.hoisted(() => ({
    get: vi.fn(), compareAndSet: vi.fn(), put: vi.fn(), remove: vi.fn(), authorize: vi.fn(),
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
    }, authorize);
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

it('publishes nothing and discards uploads when access is revoked during the upload', async () => {
    authorize.mockImplementation(async () => {
        expect(put).toHaveBeenCalledOnce();
        throw Object.assign(new Error('Forbidden'), { statusCode: 403 });
    });
    await expect(publish()).rejects.toMatchObject({ statusCode: 403 });
    expect(compareAndSet).not.toHaveBeenCalled();
    expect(remove).toHaveBeenCalledWith('staged');
});

it('stores a shortcut PNG once and retires it when its last reference is removed', async () => {
    const shortcut = { id: 'action', kind: 'action' as const, actionId: 'start-chat' as const, iconImage: { assetId } };
    const layout = WorkspaceHomeLayoutSchema.parse({ version: 1, rows: [{ id: 'row', columns: 1, cells: [
        { id: 'cell', span: 1, blocks: [shortcut, { ...shortcut, id: 'copy' }] },
    ] }] });
    const options = { workspaceId: 'test', revision: 0, layout };
    const event = {} as H3Event;
    compareAndSet.mockImplementation(async (_workspace, _key, _raw, value) => {
        get.mockResolvedValue(value);
        return true;
    });
    await expect(writeWorkspaceHome(event, { ...options, uploads: [{ id: assetId, data: 'data:image/png;base64,AAAA' }] }, authorize))
        .rejects.toMatchObject({ statusCode: 400 });
    const data = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
    await writeWorkspaceHome(event, { ...options, uploads: [{ id: assetId, data }] }, authorize);
    expect(put).toHaveBeenCalledTimes(1);
    expect(put).toHaveBeenCalledWith(expect.any(Uint8Array), 'image/png');
    layout.rows[0]!.cells[0]!.blocks.pop();
    await writeWorkspaceHome(event, { ...options, revision: 1, uploads: [] }, authorize);
    expect(remove).not.toHaveBeenCalled();
    await writeWorkspaceHome(event, { ...options, revision: 2, layout: null, uploads: [] }, authorize);
    expect(remove).toHaveBeenCalledWith('staged');
    layout.rows[0]!.cells[0]!.blocks.push(block);
    expect(WorkspaceHomeLayoutSchema.safeParse(layout).success).toBe(false);
});
