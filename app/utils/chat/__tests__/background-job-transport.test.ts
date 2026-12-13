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
