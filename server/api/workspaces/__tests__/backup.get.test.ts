// @vitest-environment node
import { access, mkdtemp } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { H3Event } from 'h3';
import type { Readable } from 'node:stream';
import { scanCloudBackup } from '~~/shared/storage/workspace-archive';

vi.mock('node:fs/promises', async load => {
    const fs = await load<typeof import('node:fs/promises')>();
    return { ...fs, mkdtemp: vi.fn(fs.mkdtemp) };
});

vi.mock('h3', async (importOriginal) => ({
    ...await importOriginal<typeof import('h3')>(),
    defineEventHandler: (handler: unknown) => handler,
    getQuery: () => ({ workspaceId: 'ws-audit' }),
    setResponseHeader: vi.fn(),
    sendStream: (_event: unknown, stream: Readable) => stream,
}));
const { backupSnapshot, presignDownload, localFetch, listUserWorkspaces } = vi.hoisted(() => ({
    backupSnapshot: vi.fn(), presignDownload: vi.fn(), localFetch: vi.fn(), listUserWorkspaces: vi.fn(),
}));
vi.mock('nitropack/runtime', () => ({ useNitroApp: () => ({ localFetch }) }));
vi.mock('#imports', () => ({ useRuntimeConfig: () => ({ sync: { provider: 'sqlite' } }) }));
vi.mock('../_helpers', () => ({
    requireWorkspaceSession: async () => ({ authenticated: true, role: 'owner', user: { id: 'user-audit' }, workspace: { id: 'ws-audit', name: 'Audit' } }),
}));
vi.mock('../../../auth/session', () => ({ getAuthorizationRevision: () => 1 }));
vi.mock('../../../auth/store/registry', () => ({ getAuthWorkspaceStore: () => ({ listUserWorkspaces }) }));
vi.mock('../../../sync/gateway/registry', () => ({ getActiveSyncGatewayAdapter: () => ({ backupSnapshot }) }));
vi.mock('../../../storage/gateway/registry', () => ({ getActiveStorageGatewayAdapter: () => ({ id: 'fixture', presignDownload }) }));
vi.mock('../../../utils/headers', () => ({ setNoCacheHeaders: vi.fn() }));
vi.mock('../../../utils/sync/is-sync-enabled', () => ({ isSyncEnabled: () => true }));
vi.mock('../../../utils/rate-limit/enforce', () => ({ enforceRateLimit: vi.fn() }));
vi.mock('../../../utils/sync/rate-limiter', () => ({ checkSyncRateLimit: vi.fn(), recordSyncRequest: vi.fn() }));

// Failure boundaries: background rows can omit ordering, explicit keys must stay
// unchanged, and malformed required fields must still reject the whole export.
describe('GET /api/workspaces/backup message ordering', () => {
    const hlc = '1730000000000:00000:server';
    let payload: Record<string, unknown>;
    beforeEach(() => {
        listUserWorkspaces.mockReset().mockResolvedValue([{ id: 'ws-audit', name: 'Audit', role: 'owner' }]);
        payload = {
            id: 'assistant-audit', thread_id: 'thread-audit', role: 'assistant',
            index: 1, deleted: false, created_at: 1, updated_at: 2, clock: 2,
            data: { content: 'Background reply' },
        };
        backupSnapshot.mockReset().mockImplementation(async () => ({
            workspaceId: 'ws-audit', snapshotId: 'snapshot-audit', highWatermark: 2,
            nextPageToken: null,
            items: [{ kind: 'row', tableName: 'messages', pk: payload.id, payload,
                revision: { clock: 2, hlc, opId: 'op-audit' } }],
        }));
    });

    afterEach(() => vi.unstubAllGlobals());

    async function exportRows(event = { context: {} } as H3Event) {
        const handler = (await import('../backup.get')).default;
        const stream = await handler(event) as unknown as Readable;
        const chunks: Uint8Array<ArrayBuffer>[] = [];
        for await (const chunk of stream) chunks.push(new Uint8Array(chunk));
        const rows: Record<string, unknown>[] = [];
        await scanCloudBackup(new Blob(chunks), async frame => {
            if (frame.row) rows.push(frame.row);
        });
        return rows;
    }

    it('rejects an unavailable record on the second page with its evidence reference', async () => {
        const page = { workspaceId: 'ws-audit', snapshotId: 'snapshot-audit', highWatermark: 2, items: [] };
        const marker = { tableName: 'messages', pk: 'missing', originalKind: 'row',
            snapshotId: page.snapshotId, highWatermark: 2, evidenceRef: 'evidence-1', reason: 'invalid' };
        backupSnapshot.mockResolvedValueOnce({ ...page, nextPageToken: 'next' })
            .mockResolvedValueOnce({ ...page, nextPageToken: null, unavailable: [marker] });
        await expect(exportRows()).rejects.toMatchObject({ statusCode: 409, data: { unavailable: [marker] } });
        expect(backupSnapshot).toHaveBeenCalledTimes(2);
    });

    it('removes the spool when the response is destroyed before the first read', async () => {
        const handler = (await import('../backup.get')).default;
        const stream = await handler({ context: {} } as H3Event) as unknown as Readable;
        const directory = await vi.mocked(mkdtemp).mock.results.at(-1)!.value;
        await access(directory);
        stream.destroy();
        await vi.waitFor(async () => expect(access(directory)).rejects.toMatchObject({ code: 'ENOENT' }));
    });

    it.each(['viewer', 'editor'])('denies a current %s before capturing any archive rows', async role => {
        listUserWorkspaces.mockResolvedValue([{ id: 'ws-audit', name: 'Audit', role }]);
        await expect(exportRows()).rejects.toMatchObject({ statusCode: 403 });
        expect(backupSnapshot).not.toHaveBeenCalled();
    });

    it('exports background messages using their snapshot revision without mutating source rows', async () => {
        const rows = await exportRows();
        expect(rows).toMatchObject([{ id: 'assistant-audit', order_key: hlc, data: { content: 'Background reply' } }]);
        expect(payload).not.toHaveProperty('order_key');
    });

    it('preserves an explicit message order key', async () => {
        payload.order_key = 'original-order';
        expect(await exportRows()).toMatchObject([{ order_key: 'original-order' }]);
    });

    it.each([
        ['/api/storage/fixture', true],
        ['https://files.example.test/original', false],
    ] as const)('retrieves %s with credentials scoped to its transport', async (url, internal) => {
        const bytes = 'backup fixture';
        const hash = 'sha256:' + createHash('sha256').update(bytes).digest('hex');
        const row = { hash, storage_id: 'file-id', storage_provider_id: 'fixture', size_bytes: bytes.length,
            created_at: 1, updated_at: 2, clock: 2, deleted: false };
        backupSnapshot.mockResolvedValue({ workspaceId: 'ws-audit', snapshotId: 'snapshot-audit', highWatermark: 2,
            nextPageToken: null, items: [{ kind: 'row', tableName: 'file_meta', pk: hash, payload: row,
                revision: { clock: 2, hlc, opId: 'op-file' } }] });
        presignDownload.mockResolvedValue({ url, headers: { 'x-grant': 'fixture-grant' } });
        const received: { url: string; headers: Headers; redirect?: RequestRedirect }[] = [];
        const handle = (target: RequestInfo | URL, init?: RequestInit) => {
            received.push({ url: String(target), headers: new Headers(init?.headers), redirect: init?.redirect });
            return Promise.resolve(new Response(bytes));
        };
        const external = vi.fn(handle);
        localFetch.mockReset().mockImplementation(handle);
        vi.stubGlobal('fetch', external);
        const event = { context: {}, path: '/api/workspaces/backup',
            node: { req: { headers: { host: 'files.example.test', 'x-forwarded-proto': 'https',
                cookie: 'session=fixture', authorization: 'Bearer fixture' }, socket: { encrypted: true } } } } as unknown as H3Event;

        expect(await exportRows(event)).toMatchObject([{ hash }]);
        expect(localFetch).toHaveBeenCalledTimes(internal ? 1 : 0);
        expect(external).toHaveBeenCalledTimes(internal ? 0 : 1);
        expect(received[0]?.url).toBe(url);
        expect(received[0]?.headers.get('cookie')).toBe(internal ? 'session=fixture' : null);
        expect(received[0]?.headers.get('authorization')).toBe(internal ? 'Bearer fixture' : null);
        expect(received[0]?.headers.get('x-grant')).toBe('fixture-grant');
        expect(received[0]?.redirect).toBe('error');
    });

    it('completes a checksummed export when the original takes over two minutes with steady progress', async () => {
        const hash = 'sha256:' + createHash('sha256').update('ab').digest('hex');
        const row = { hash, storage_id: 'slow', storage_provider_id: 'fixture', size_bytes: 2,
            created_at: 1, updated_at: 2, clock: 2, deleted: false };
        backupSnapshot.mockResolvedValue({ workspaceId: 'ws-audit', snapshotId: 'snapshot-audit', highWatermark: 2,
            nextPageToken: null, items: [{ kind: 'row', tableName: 'file_meta', pk: hash, payload: row,
                revision: { clock: 2, hlc, opId: 'op-file' } }] });
        presignDownload.mockResolvedValue({ url: 'https://files.example.test/slow' });
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
        try {
            vi.stubGlobal('fetch', async (_url: URL, { signal }: RequestInit) => {
                let n = 0;
                return new Response(new ReadableStream({
                    async pull(controller) {
                        await vi.advanceTimersByTimeAsync(90_000);
                        expect(signal?.aborted).toBe(false);
                        controller.enqueue(Uint8Array.of(97 + n++));
                        if (n === 2) controller.close();
                    },
                }, { highWaterMark: 0 }));
            });
            expect(await exportRows()).toMatchObject([{ hash }]);
        } finally {
            vi.useRealTimers();
        }
    });

    it('still rejects malformed message payloads', async () => {
        delete payload.thread_id;
        await expect(exportRows()).rejects.toThrow();
    });
});
