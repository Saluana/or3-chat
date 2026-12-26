import { afterEach, describe, expect, it, vi } from 'vitest';
import { abortBackgroundJob, claimBackgroundClientTool, pollJobStatus } from '../background-job-transport';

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
