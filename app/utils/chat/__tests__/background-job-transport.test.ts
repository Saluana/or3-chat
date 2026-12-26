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

    it('restores isolated tool snapshots, retries invalid deltas and accepts legacy responses', async () => {
        const token = 'a'.repeat(64);
        const status = { id: 'job', status: 'streaming', attempt: 1 };
        const calls = [{ name: 'lookup', status: 'complete', result: 'private' }];
        const full = { ...status, tool_calls: calls, tool_validator: token };
        const delta = { ...status, tools_unchanged: token };
        const request = vi.fn()
            .mockResolvedValueOnce(Response.json(full))
            .mockRejectedValueOnce(new TypeError('dropped'))
            .mockResolvedValueOnce(Response.json(delta))
            .mockResolvedValueOnce(Response.json({ ...delta, attempt: 2 }))
            .mockResolvedValueOnce(Response.json({ ...status, tool_calls: calls }))
            .mockResolvedValueOnce(Response.json(full))
            .mockResolvedValueOnce(Response.json({ ...status, tool_calls: [] }))
            .mockResolvedValueOnce(Response.json(delta));
        vi.stubGlobal('fetch', request);
        const state = {};
        const poll = () => pollJobStatus('job', 0, undefined, 1, 0, state);
        const first = await poll();
        first.tool_calls?.splice(0);
        await expect(poll()).rejects.toMatchObject({ retryable: true });
        expect(await poll()).toEqual({ ...status, tool_calls: calls });
        await expect(poll()).rejects.toMatchObject({ retryable: true });
        expect((await poll()).tool_calls).toEqual(calls);
        await poll();
        expect((await poll()).tool_calls).toEqual([]);
        await expect(poll()).rejects.toMatchObject({ retryable: true });
        expect(request.mock.calls.map(([url]) => new URL(String(url), 'http://test').searchParams.get('tool_validator')))
            .toEqual(['1', token, token, token, '1', '1', token, '1']);
        expect(JSON.stringify(request.mock.calls)).not.toContain('private');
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
