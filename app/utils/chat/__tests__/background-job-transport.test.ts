import { afterEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_BACKGROUND_START_TIMEOUT_MS } from '~~/shared/openrouter/deadlines';
import { abortBackgroundAdmission, abortBackgroundJob, claimBackgroundClientTool, pollJobStatus } from '../background-job-transport';

vi.mock('~/core/sync/hlc', () => ({ getDeviceId: () => 'browser' }));

describe('background job transport', () => {
    afterEach(() => { vi.unstubAllGlobals(); });

    it.each([
        [{ data: { code: 'device_mismatch' } }, 1],
        [{ code: 'device_mismatch' }, 1],
        [{ statusMessage: 'Tool call belongs to another browser device' }, 1],
        [{ message: 'Another tab holds the lease' }, 0],
    ] as const)('distinguishes a device conflict from a lease conflict %j', async (body, calls) => {
        vi.stubGlobal('fetch', vi.fn().mockResolvedValue(Response.json(body, { status: 409 })));
        const mismatch = vi.fn();
        await expect(claimBackgroundClientTool('job', 'call', mismatch)).resolves.toBeNull();
        expect(mismatch).toHaveBeenCalledTimes(calls);
    });

    const token = 'a'.repeat(64);
    const status = { id: 'job', status: 'streaming', attempt: 1 };
    const calls = [{ name: 'lookup', status: 'complete', result: 'private'.repeat(1024) }];
    const full = { ...status, tool_calls: calls, tool_validator: token };
    const delta = { ...status, tools_unchanged: token };
    const validator = (url: string) => new URL(url, 'http://test').searchParams.get('tv');

    it('waits through a brief reconnect and resumes the tracked poll at its original offsets', async () => {
        const online = vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false);
        const request = vi.fn().mockResolvedValue(Response.json(status));
        vi.stubGlobal('fetch', request);
        const controller = new AbortController();
        try {
            const pending = pollJobStatus('job', 5, controller.signal, 1, 2);
            online.mockReturnValue(true);
            window.dispatchEvent(new Event('online'));
            online.mockReturnValue(false);
            window.dispatchEvent(new Event('offline'));
            await new Promise(resolve => setTimeout(resolve, 0));
            expect(request).not.toHaveBeenCalled();
            online.mockReturnValue(true);
            window.dispatchEvent(new Event('online'));
            await expect(pending).resolves.toEqual(status);
            expect(request).toHaveBeenCalledTimes(1);
            expect(request.mock.calls[0]![0]).toBe('/api/jobs/job/status?offset=5&reasoning_offset=2&attempt=1');
        } finally {
            controller.abort();
            online.mockRestore();
        }
    });

    it('removes offline poll listeners on cancellation and never fetches on later reconnect', async () => {
        const online = vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false);
        const controller = new AbortController();
        const listen = vi.spyOn(window, 'addEventListener');
        const remove = vi.spyOn(window, 'removeEventListener');
        const removeAbort = vi.spyOn(controller.signal, 'removeEventListener');
        const request = vi.fn().mockResolvedValue(Response.json(status));
        vi.stubGlobal('fetch', request);
        try {
            const pending = pollJobStatus('job', 0, controller.signal);
            controller.abort();
            await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
            const listener = listen.mock.calls.find(([name]) => name === 'online')?.[1];
            expect(listener).toBeTypeOf('function');
            expect(remove).toHaveBeenCalledWith('online', listener);
            expect(removeAbort).toHaveBeenCalledWith('abort', expect.any(Function));
            online.mockReturnValue(true);
            window.dispatchEvent(new Event('online'));
            await Promise.resolve();
            expect(request).not.toHaveBeenCalled();
        } finally {
            listen.mockRestore();
            remove.mockRestore();
            removeAbort.mockRestore();
            online.mockRestore();
        }
    });

    it('reports transport and server failures after reconnect before a normal poll succeeds', async () => {
        const online = vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false);
        const request = vi.fn()
            .mockRejectedValueOnce(new TypeError('connection dropped'))
            .mockResolvedValueOnce(Response.json({}, { status: 503 }))
            .mockResolvedValueOnce(Response.json(status));
        vi.stubGlobal('fetch', request);
        const controller = new AbortController();
        const poll = () => pollJobStatus('job', 0, controller.signal);
        try {
            const first = poll();
            const offlineCalls = request.mock.calls.length;
            online.mockReturnValue(true);
            window.dispatchEvent(new Event('online'));
            await expect(first).rejects.toMatchObject({ kind: 'transport', retryable: true });
            await expect(poll()).rejects.toMatchObject({ kind: 'server', statusCode: 503, retryable: true });
            await expect(poll()).resolves.toEqual(status);
            expect(offlineCalls).toBe(0);
            expect(request).toHaveBeenCalledTimes(3);
        } finally {
            controller.abort();
            online.mockRestore();
        }
    });

    it('keeps one-off status checks independent of the tracker connectivity wait', async () => {
        vi.stubGlobal('navigator', { onLine: false });
        vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new TypeError('disconnected')));
        await expect(pollJobStatus('job')).rejects.toMatchObject({ kind: 'transport', retryable: true });
    });

    it('isolates retained fields and arrays across transport errors, edits and legacy resets', async () => {
        const changed = [{ ...calls[0], result: 'updated'.repeat(1024) }];
        const request = vi.fn()
            .mockResolvedValueOnce(Response.json(full))
            .mockRejectedValueOnce(new TypeError('dropped'))
            .mockResolvedValueOnce(Response.json(delta))
            .mockResolvedValueOnce(Response.json(delta))
            .mockResolvedValueOnce(Response.json({ ...full, tool_calls: changed, tool_validator: 'b'.repeat(64) }))
            .mockResolvedValueOnce(Response.json({ ...status, tool_calls: [] }))
            .mockResolvedValueOnce(Response.json({ ...status, tool_calls: calls }));
        vi.stubGlobal('fetch', request);
        const state = {};
        const poll = () => pollJobStatus('job', 0, undefined, 1, 0, state);
        const first = await poll();
        first.tool_calls![0]!.result = 'edited';
        await expect(poll()).rejects.toMatchObject({ retryable: true });
        const second = await poll();
        expect(second).toEqual({ ...status, tool_calls: calls });
        second.tool_calls!.splice(0);
        expect((await poll()).tool_calls).toEqual(calls);
        expect((await poll()).tool_calls).toEqual(changed);
        expect((await poll()).tool_calls).toEqual([]);
        expect((await poll()).tool_calls).toEqual(calls);
        expect(request.mock.calls.map(([url]) => validator(String(url))))
            .toEqual(['1', token, token, token, token, 'b'.repeat(64), '1']);
        expect(JSON.stringify(request.mock.calls)).not.toContain('private');
    });

    it.each([
        { ...delta, attempt: 2 }, { ...delta, id: 'other' }, { ...delta, content_reset: true },
        { ...delta, status: 'error' }, { ...delta, tools_unchanged: 'f'.repeat(64) },
        { ...delta, tool_calls: [] },
    ])('falls back once on a stale or contradictory delta %j', async invalid => {
        const request = vi.fn()
            .mockResolvedValueOnce(Response.json(full))
            .mockResolvedValueOnce(Response.json(invalid))
            .mockResolvedValueOnce(Response.json({ ...status, tool_calls: calls }))
            .mockResolvedValueOnce(Response.json(delta));
        vi.stubGlobal('fetch', request);
        const state = {};
        const poll = () => pollJobStatus('job', 0, undefined, 1, 0, state);
        await poll();
        await expect(poll()).rejects.toMatchObject({ retryable: true });
        expect((await poll()).tool_calls).toEqual(calls);
        await expect(poll()).rejects.toMatchObject({ retryable: false, kind: 'protocol' });
        expect(request.mock.calls.map(([url]) => validator(String(url)))).toEqual(['1', token, null, null]);
    });

    it('never echoes across jobs, attempts, missing state or nested snapshots from earlier servers', async () => {
        const request = vi.fn()
            .mockResolvedValueOnce(Response.json(full))
            .mockResolvedValueOnce(Response.json({ ...full, id: 'other' }))
            .mockResolvedValueOnce(Response.json({ ...full, id: 'other', attempt: 2 }))
            .mockResolvedValueOnce(Response.json({ ...full, tool_calls: [{ ...calls[0], delegation: {} }] }))
            .mockResolvedValueOnce(Response.json(delta));
        vi.stubGlobal('fetch', request);
        const state = {};
        await pollJobStatus('job', 0, undefined, 1, 0, state);
        await pollJobStatus('other', 0, undefined, 1, 0, state);
        await pollJobStatus('other', 0, undefined, 2, 0, state);
        await pollJobStatus('job', 0, undefined, 1, 0, state);
        await expect(pollJobStatus('job', 0, undefined, 1, 0, state)).rejects.toMatchObject({ retryable: true });
        expect(request.mock.calls.map(([url]) => validator(String(url)))).toEqual(Array(5).fill('1'));
    });

    it('negotiates reuse as soon as a tool arrives after empty polls', async () => {
        const request = vi.fn()
            .mockResolvedValueOnce(Response.json(status))
            .mockResolvedValueOnce(Response.json({ ...status, tool_calls: [] }))
            .mockResolvedValueOnce(Response.json(full))
            .mockResolvedValueOnce(Response.json(delta));
        vi.stubGlobal('fetch', request);
        const state = {};
        const poll = () => pollJobStatus('job', 0, undefined, 1, 0, state);
        await poll();
        await poll();
        for (let i = 0; i < 2; i++) expect((await poll()).tool_calls).toEqual(calls);
        expect(request.mock.calls.map(([url]) => validator(String(url))))
            .toEqual(['1', '1', '1', token]);
    });

    it.each([
        ['admission', 'headers'], ['admission', 'body'], ['job', 'headers'], ['job', 'body'],
    ] as const)('releases a pending %s stop with stalled %s without confirming cancellation', async (target, phase) => {
        vi.useFakeTimers();
        const cancel = vi.fn();
        const request = vi.fn((_url: string, _init: RequestInit) => phase === 'headers'
            ? new Promise<Response>(() => {})
            : Promise.resolve(new Response(new ReadableStream({ cancel }))));
        vi.stubGlobal('fetch', request);
        const outcome = vi.fn();
        const failed = vi.fn();
        try {
            const stopping = target === 'job' ? abortBackgroundJob('job', outcome) : abortBackgroundAdmission('start', 'workspace');
            void stopping.then(outcome, failed);
            await vi.advanceTimersByTimeAsync(DEFAULT_BACKGROUND_START_TIMEOUT_MS + 1);
            expect(failed).toHaveBeenCalledOnce();
            expect(outcome).not.toHaveBeenCalled();
            expect(request).toHaveBeenCalledOnce();
            if (phase === 'headers') expect(request.mock.calls[0]![1].signal?.aborted).toBe(true);
            else expect(cancel).toHaveBeenCalledOnce();
        } finally {
            vi.useRealTimers();
        }
    });

    it('includes session credentials on status and abort', async () => {
        const request = vi.fn()
            .mockResolvedValueOnce(Response.json({ status: 'streaming' }))
            .mockResolvedValueOnce(Response.json({ aborted: true }));
        vi.stubGlobal('fetch', request);
        await pollJobStatus('job');
        await expect(abortBackgroundJob('job')).resolves.toBe(true);
        expect(request.mock.calls.map(([, init]) => init.credentials)).toEqual(['include', 'include']);
    });
});
