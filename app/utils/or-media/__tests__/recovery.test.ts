import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { videos } from '~~/shared/or-media/videos';
import type { WorkspaceOperationScope } from '~/utils/chat/workspace-access';
import { isActive, readReceipt, retainUnsaved, unsavedFile, withActiveJob } from '../recovery';
import { generate } from '../transport';

vi.mock('~/core/auth/useUserApiKey', () => ({
    useUserApiKey: () => ({ apiKey: { value: '' } }), getUserApiKeyGeneration: () => 1,
}));

const scope = { signal: new AbortController().signal, generation: 1, assertCurrent() {} } as WorkspaceOperationScope;
const job = 'pending-video';
const send = vi.fn();
const retrieve = () => generate(videos, {}, {}, scope, job, true);
beforeEach(() => {
    vi.useFakeTimers();
    const storage = new Map<string, string>();
    vi.stubGlobal('sessionStorage', {
        getItem: (key: string) => storage.get(key), setItem: (k: string, v: string) => storage.set(k, v),
        removeItem: (key: string) => storage.delete(key),
    });
    sessionStorage.setItem(job, JSON.stringify({ poll: 'original', expires: Date.now() + 86400000 }));
    vi.stubGlobal('fetch', send.mockReset());
});
afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); });

it('honors Retry-After only for existing jobs and never submits during recovery', async () => {
    send.mockResolvedValueOnce(Response.json({}, { status: 429, headers: { 'Retry-After': '12' } }))
        .mockResolvedValueOnce(new Response('0000ftypisom'));
    const request = withActiveJob(job, retrieve);
    expect(isActive(job)).toBe(true);
    await expect(withActiveJob(job, retrieve)).rejects.toThrow('already');
    await vi.advanceTimersByTimeAsync(11999);
    expect(send).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(1);
    await expect(request).resolves.toMatchObject({ type: 'video/mp4' });
    expect(isActive(job)).toBe(false);
    expect(send).toHaveBeenCalledTimes(2);
    for (const [, init] of send.mock.calls) expect(JSON.parse(init.body).receipt.poll).toBe('original');
});

it('retains interrupted jobs, removes terminal receipts, and never resubmits expired jobs', async () => {
    send.mockResolvedValueOnce(Response.json({}, { status: 503, headers: { 'Retry-After': '300' } }))
        .mockResolvedValueOnce(Response.json({ mediaError: 'Job failed' }, { status: 422 }));
    await expect(retrieve()).rejects.toThrow('503');
    expect(readReceipt(job)?.poll).toBe('original');
    await expect(retrieve()).rejects.toThrow('Job failed');
    expect(readReceipt(job)).toBeUndefined();
    sessionStorage.setItem(job, JSON.stringify({ poll: 'old', expires: Date.now() - 1 }));
    await expect(retrieve()).rejects.toThrow('unexpired');
    expect(send).toHaveBeenCalledTimes(2);
});

it('offers a temporary file only for storage failures in the current workspace session', () => {
    const file = new File(['image'], 'picture.png');
    expect(retainUnsaved(scope, job, file, new Error('Rejected by policy'))).toBe(false);
    expect(unsavedFile(scope, job)).toBeUndefined();
    expect(retainUnsaved(scope, job, file, { code: 'ERR_FILE_TOO_LARGE' })).toBe(true);
    expect(unsavedFile(scope, job)).toBe(file);
    expect(unsavedFile({ ...scope, generation: 2 }, job)).toBeUndefined();
    expect(unsavedFile({ ...scope, assertCurrent() { throw new Error('revoked'); } }, job)).toBeUndefined();
    vi.advanceTimersByTime(900001);
    expect(unsavedFile(scope, job)).toBeUndefined();
});

it('redeems a background handle and uses only the returned polling receipt thereafter', async () => {
    send.mockResolvedValueOnce(Response.json({ poll: 'resumed', proof: 'proof', model: 'fixture/video' }))
        .mockResolvedValueOnce(new Response('0000ftypisom'));
    const request = generate(videos, {}, {}, scope, 'background', 'sealed');
    await vi.advanceTimersByTimeAsync(5000);
    await expect(request).resolves.toMatchObject({ type: 'video/mp4' });
    const bodies = send.mock.calls.map(([, init]) => JSON.parse(init.body));
    expect(bodies).toMatchObject([{ recovery: 'sealed', args: {} }, { receipt: { poll: 'resumed' }, args: {} }]);
    expect(bodies[1]).not.toHaveProperty('recovery');
});
