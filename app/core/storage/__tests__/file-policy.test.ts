import { afterEach, expect, it, vi } from 'vitest';
import { cancelFilePolicyRequests, getVerifiedFilePolicy, isCurrentCachePolicy, loadFilePolicy, subscribeVerifiedFilePolicy } from '../file-policy';
import { DEFAULT_FILE_POLICY } from '~~/shared/storage/file-policy';

afterEach(() => { cancelFilePolicyRequests(); vi.unstubAllGlobals(); });

it('shares only simultaneous checks and isolates workspace and caller cancellation', async () => {
    vi.stubGlobal('navigator', { onLine: true });
    const controller = new AbortController();
    const fetchPolicy = vi.fn(async () => Response.json(DEFAULT_FILE_POLICY));
    vi.stubGlobal('fetch', fetchPolicy);
    const cancelled = loadFilePolicy('a', controller.signal);
    const current = loadFilePolicy('a');
    const other = loadFilePolicy('b');
    controller.abort();
    await expect(cancelled).rejects.toMatchObject({ name: 'AbortError' });
    await expect(Promise.all([current, other])).resolves.toEqual([DEFAULT_FILE_POLICY, DEFAULT_FILE_POLICY]);
    expect(fetchPolicy).toHaveBeenCalledTimes(2);
    await loadFilePolicy('a');
    expect(fetchPolicy).toHaveBeenCalledTimes(3);
});

it('prevents late responses from replacing the new session policy', async () => {
    vi.stubGlobal('navigator', { onLine: true });
    let finish!: (response: Response) => void;
    vi.stubGlobal('fetch', vi.fn().mockReturnValueOnce(new Promise(resolve => { finish = resolve; }))
        .mockResolvedValueOnce(Response.json(DEFAULT_FILE_POLICY)));
    const stale = loadFilePolicy('switch');
    cancelFilePolicyRequests();
    await expect(stale).rejects.toMatchObject({ name: 'AbortError' });
    await loadFilePolicy('switch');
    finish(Response.json({ ...DEFAULT_FILE_POLICY, maxCachedFileBytes: 0 }));
    await Promise.resolve();
    expect(getVerifiedFilePolicy('switch')).toEqual(DEFAULT_FILE_POLICY);
});

it('notifies only on initial verification and changed cache limits, and unsubscribes', async () => {
    vi.stubGlobal('navigator', { onLine: true });
    const listener = vi.fn();
    const stop = subscribeVerifiedFilePolicy(listener);
    try {
        for (const retentionDays of [14, 14, 1, 1]) {
            vi.stubGlobal('fetch', async () => Response.json({ ...DEFAULT_FILE_POLICY, retentionDays }));
            await loadFilePolicy('limits');
        }
        expect(isCurrentCachePolicy('limits', DEFAULT_FILE_POLICY)).toBe(false);
        expect(listener).toHaveBeenCalledTimes(2);
        expect(listener).toHaveBeenLastCalledWith('limits', expect.objectContaining({ retentionDays: 1 }));
    } finally { stop(); }
    await loadFilePolicy('other-limits');
    expect(listener).toHaveBeenCalledTimes(2);
});
