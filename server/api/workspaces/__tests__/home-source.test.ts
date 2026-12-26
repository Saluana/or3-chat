// @vitest-environment node
import type { H3Event } from 'h3';
import { expect, it, vi } from 'vitest';
import handler from '../home-source.post';

const { load, body, read, guard } = vi.hoisted(() => ({
    load: vi.fn().mockResolvedValue({ rows: [] }), body: vi.fn(), read: vi.fn(), guard: vi.fn(),
}));
vi.mock('../_helpers', () => ({ requireWorkspaceSession: async () => ({ user: { id: 'u' }, workspace: { id: 'w' } }) }));
vi.mock('../../../auth/can', () => ({ requireCan: vi.fn() }));
vi.mock('../../../utils/headers', () => ({ setNoCacheHeaders: vi.fn() }));
vi.mock('../../../utils/security/cloud-mutation', () => ({ requireCloudMutation: guard }));
vi.mock('../../../utils/security/limited-json-body', () => ({ readLimitedJsonBody: body }));
vi.mock('../../../utils/rate-limit/enforce', () => ({ enforceRateLimit: vi.fn() }));
vi.mock('../../../utils/sync/rate-limiter', () => ({ checkSyncRateLimit: vi.fn(), recordSyncRequest: vi.fn() }));
vi.mock('../../../workspaces/chat-home', () => ({ readWorkspaceHome: read }));
vi.mock('../../../workspaces/widget-source', async original => ({
    ...await original<typeof import('../../../workspaces/widget-source')>(), fetchWidgetRows: load,
}));

it('limits members to the exact published source and owners to their own workspace', async () => {
    const event = {} as H3Event;
    const source = { url: 'https://example.org/feed', format: 'feed' };
    const id = crypto.randomUUID();
    const input = { workspaceId: 'w', userId: 'u', id, source, preview: false };
    const layout = { rows: [{ cells: [{ blocks: [{ id, kind: 'generated', source }] }] }] };
    read.mockResolvedValue({ layout, canEdit: false });
    for (const changes of [{ userId: 'other' }, { workspaceId: 'other' }, { preview: true },
        { source: { ...source, url: 'https://example.org/other' } }, { source: { ...source, bindings: [{ path: 'other' }] } }, { id: crypto.randomUUID() }]) {
        body.mockResolvedValue({ ...input, ...changes });
        await expect(handler(event)).rejects.toThrow();
    }
    expect(load).not.toHaveBeenCalled();
    body.mockResolvedValue(input);
    await handler(event);
    expect(load).toHaveBeenCalledWith(source);
    read.mockResolvedValue({ canEdit: true, canUploadArtwork: true });
    body.mockResolvedValue({ ...input, preview: true });
    await handler(event);
    expect(load).toHaveBeenCalledTimes(2);
    expect(guard).toHaveBeenCalledTimes(8);
});

it('shares concurrent published reads, rechecks access, expires results and never caches failures', async () => {
    const event = {} as H3Event;
    const source = { url: 'https://example.org/public', format: 'feed' };
    const id = crypto.randomUUID();
    const layout = { rows: [{ cells: [{ blocks: [{ id, kind: 'generated', source }] }] }] };
    body.mockResolvedValue({ workspaceId: 'w', userId: 'u', id, source, preview: false });
    read.mockResolvedValue({ layout });
    load.mockReset().mockResolvedValue({ rows: [{ title: 'News' }] });
    vi.useFakeTimers();
    try {
        await Promise.all([handler(event), handler(event)]);
        expect(load).toHaveBeenCalledTimes(1);
        read.mockResolvedValueOnce({ layout: null });
        await expect(handler(event)).rejects.toMatchObject({ statusCode: 403 });
        vi.advanceTimersByTime(300001);
        load.mockRejectedValueOnce(new Error('offline'));
        await expect(handler(event)).rejects.toMatchObject({ statusCode: 502 });
        await expect(handler(event)).resolves.toEqual({ rows: [{ title: 'News' }] });
        expect(load).toHaveBeenCalledTimes(3);
    } finally { vi.useRealTimers(); }
});

it('authorizes the published parameter before resolving a member selection', async () => {
    const event = {} as H3Event;
    const source = { url: 'https://example.org/item/1', format: 'json', refreshMinutes: 1,
        parameter: { label: 'Item', key: '$last', options: ['1', '2'] } };
    const id = crypto.randomUUID();
    const input = { workspaceId: 'w', userId: 'u', id, source, preview: false };
    read.mockResolvedValue({ layout: { rows: [{ cells: [{ blocks: [{ id, kind: 'generated', source }] }] }] } });
    load.mockReset().mockResolvedValue({ rows: [] });
    body.mockResolvedValue({ ...input, option: 9 });
    await expect(handler(event)).rejects.toThrow();
    expect(load).not.toHaveBeenCalled();
    body.mockResolvedValue({ ...input, option: 1 });
    await handler(event);
    expect(load).toHaveBeenCalledWith({ ...source, url: 'https://example.org/item/2' });
});

it('only returns a sanitized category for recognized upstream failures', async () => {
    const { WidgetReadFailure } = await import('../../../workspaces/widget-source');
    const source = { url: 'https://example.org/slow', format: 'json' };
    body.mockResolvedValue({ workspaceId: 'w', userId: 'u', id: crypto.randomUUID(), source, preview: true });
    read.mockResolvedValue({ canEdit: true, canUploadArtwork: true });
    load.mockRejectedValueOnce(new WidgetReadFailure('timeout'));
    await expect(handler({} as H3Event)).rejects.toMatchObject({ statusCode: 502, data: { reason: 'timeout' } });
});
