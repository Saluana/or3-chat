import { afterEach, describe, expect, it, vi } from 'vitest';
import { clearWorkspaceChatLimitsCache, invalidateWorkspaceChatLimits, loadWorkspaceChatLimits, resolveWorkspaceChatLimits } from '../workspace-chat-limits';
import * as remote from '~/utils/remote-access';
import { evictWorkspaceDb, setActiveWorkspaceDb } from '~/db/client';

const limits = { toolIterations: 4, generatedImages: 2 };

afterEach(() => {
    clearWorkspaceChatLimitsCache();
    vi.restoreAllMocks();
    vi.useRealTimers();
});

describe('workspace chat limits', () => {
    it('loads remote send limits through the paired Mac and surfaces a denied workspace', async () => {
        vi.spyOn(remote, 'isRemoteAccess').mockReturnValue(true);
        const request = vi.spyOn(remote, 'workspaceFetch')
            .mockResolvedValueOnce(Response.json(limits))
            .mockResolvedValueOnce(new Response(null, { status: 403 }));
        await expect(loadWorkspaceChatLimits('mac/a')).resolves.toEqual(limits);
        expect(request).toHaveBeenCalledWith('/api/chat/limits?workspaceId=mac%2Fa', { signal: expect.anything() });
        await expect(loadWorkspaceChatLimits('mac/b')).rejects.toMatchObject({ response: { status: 403 } });
    });

    it('reuses fresh limits instead of adding a lookup to every send', async () => {
        const load = vi.fn(async () => limits);
        expect(await resolveWorkspaceChatLimits('ws-1', load)).toEqual(limits);
        expect(await resolveWorkspaceChatLimits('ws-1', load)).toEqual(limits);
        expect(load).toHaveBeenCalledTimes(1);
        await resolveWorkspaceChatLimits('ws-2', load);
        expect(load).toHaveBeenCalledTimes(2);
    });

    it('keeps the last known workspace limits when a later refresh fails', async () => {
        vi.useFakeTimers();
        vi.setSystemTime(1_000_000);
        await resolveWorkspaceChatLimits('ws-1', async () => limits);
        vi.setSystemTime(1_000_000 + 61_000);
        const failing = vi.fn(async () => { throw new Error('503'); });
        expect(await resolveWorkspaceChatLimits('ws-1', failing)).toEqual(limits);
        expect(failing).toHaveBeenCalledTimes(1);
    });

    it('surfaces a failure when the workspace has no known limits', async () => {
        await expect(resolveWorkspaceChatLimits('ws-1', async () => { throw new Error('503'); })).rejects.toThrow('503');
        await expect(resolveWorkspaceChatLimits('ws-1', async () => ({ toolIterations: 0 }))).rejects.toThrow();
    });

    it.each([401, 403, 404])('forgets limits after access is rejected with %i', async status => {
        vi.useFakeTimers();
        await resolveWorkspaceChatLimits('ws-1', async () => limits);
        vi.setSystemTime(Date.now() + 61_000);
        const denied = Object.assign(new Error('denied'), { response: { status } });
        await expect(resolveWorkspaceChatLimits('ws-1', async () => { throw denied; })).rejects.toBe(denied);
        await expect(resolveWorkspaceChatLimits('ws-1', async () => { throw new Error('offline'); })).rejects.toThrow('offline');
    });

    it('reports Stop as a cancellation and passes the signal to the request', async () => {
        await resolveWorkspaceChatLimits('ws-1', async () => limits);
        vi.useFakeTimers();
        vi.setSystemTime(Date.now() + 61_000);
        const controller = new AbortController();
        const load = vi.fn(async (signal?: AbortSignal) => {
            controller.abort();
            throw Object.assign(new Error('fetch aborted'), { cause: signal?.reason });
        });
        await expect(resolveWorkspaceChatLimits('ws-1', load, controller.signal)).rejects.toMatchObject({ name: 'AbortError' });
        expect(load.mock.calls[0]?.[0]?.aborted).toBe(true);
    });

    it('joins four concurrent loads and lets one reader cancel without affecting the rest', async () => {
        let finish!: (limits: unknown) => void;
        const load = vi.fn((_signal?: AbortSignal) => new Promise<unknown>(resolve => { finish = resolve; }));
        const controller = new AbortController();
        const callers = Array.from({ length: 4 }, (_, i) => resolveWorkspaceChatLimits('ws-1', load,
            i === 0 ? controller.signal : undefined));
        await Promise.resolve();
        controller.abort();
        await expect(callers[0]).rejects.toMatchObject({ name: 'AbortError' });
        expect(load.mock.calls[0]?.[0]?.aborted).toBe(false);
        finish(limits);
        expect(await Promise.all(callers.slice(1))).toEqual([limits, limits, limits]);
        expect(load).toHaveBeenCalledOnce();
        const stopped = new AbortController();
        stopped.abort();
        await expect(resolveWorkspaceChatLimits('ws-1', load, stopped.signal)).rejects.toMatchObject({ name: 'AbortError' });
    });

    it('drops pending reads on a workspace switch and reloads after an admin save', async () => {
        const old = resolveWorkspaceChatLimits('ws-1', () => new Promise(() => {}));
        await Promise.resolve();
        setActiveWorkspaceDb('ws-2');
        try {
            await expect(old).rejects.toMatchObject({ name: 'AbortError' });
            const load = vi.fn(async () => limits);
            await resolveWorkspaceChatLimits('ws-2', load);
            invalidateWorkspaceChatLimits();
            await resolveWorkspaceChatLimits('ws-2', load);
            expect(load).toHaveBeenCalledTimes(2);
        } finally {
            setActiveWorkspaceDb(null);
            evictWorkspaceDb('ws-2');
        }
    });
});
