import { afterEach, expect, it, vi } from 'vitest';
import type { WorkspaceHomeSettings } from '~~/shared/workspace-chat-home/settings';
import { homeForPane, readDesign } from '../widget-assets';
import { subscribeSource, discardSourceGrant } from '../widget-source-runtime';
import { clearPrivateCaches } from '~/utils/private-cache-reset';
import { previousHeight, rememberHeight } from '../../tool-cards/widget-size';

afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
});

const assetId = crypto.randomUUID();
function home(): WorkspaceHomeSettings {
    return { revision: 1, canEdit: false, canUploadArtwork: false, layout: { version: 1, rows: [
        { id: 'r', columns: 1, cells: [{ id: 'c', span: 1, blocks: [
            { kind: 'generated', assetId, id: crypto.randomUUID(), title: 'Clock', fields: [] },
        ] }] },
    ] } };
}

it('retains the same Home when its pane is cached and releases it on logout', () => {
    const { layout } = home();
    expect(homeForPane(layout, true)).toBe(layout);
    expect(homeForPane(layout, false)).toBe(layout);
    expect(homeForPane(null, false)).toBeNull();
    expect(homeForPane({ version: 1, rows: [] }, false)).toBeNull();
});

it('only coalesces accessible design reads within one authenticated settings snapshot', async () => {
    const fetch = vi.fn().mockResolvedValue('<div>Clock</div>');
    vi.stubGlobal('$fetch', fetch);
    const settings = home();
    const read = () => readDesign(settings, 'owner', 'ws', assetId);
    expect(await Promise.all([read(), read()])).toEqual(['<div>Clock</div>', '<div>Clock</div>']);
    await read();
    expect(fetch).toHaveBeenCalledTimes(1);
    await readDesign(settings, 'member', 'ws', assetId);
    await readDesign(settings, 'owner', 'other', assetId);
    await readDesign(home(), 'owner', 'ws', assetId);
    settings.revision++;
    await read();
    settings.layout = null;
    await read();
    await read();
    expect(fetch).toHaveBeenCalledTimes(7);
});

it('retries a failed design read and never caches invalid HTML', async () => {
    const fetch = vi.fn().mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce('').mockResolvedValue('ok');
    vi.stubGlobal('$fetch', fetch);
    const settings = home();
    const read = () => readDesign(settings, 'owner', 'ws', assetId);
    await expect(read()).rejects.toThrow('offline');
    await expect(read()).rejects.toThrow();
    expect(await read()).toBe('ok');
});

it('reuses approved snapshots until their original deadline, with separate one-time grants and revocation', async () => {
    vi.useFakeTimers();
    const reader = vi.fn(async () => ({ rows: [{ title: 'Headline' }] }));
    const key = 'unique-widget';
    const grant = 'approved-address';
    const original = subscribeSource(key, reader, grant);
    original.visible(true);
    await vi.advanceTimersByTimeAsync(0);
    original.dispose();
    const temporary = subscribeSource(key, reader);
    expect(temporary.state.rows).toHaveLength(0);
    temporary.dispose();
    await vi.advanceTimersByTimeAsync(899_999);
    const next = subscribeSource(key, reader, grant);
    expect(next.state.rows[0]?.title).toBe('Headline');
    next.visible(true);
    expect(reader).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(reader).toHaveBeenCalledTimes(2);
    next.dispose();
    discardSourceGrant(grant);
    const revoked = subscribeSource(key, reader, grant);
    expect(revoked.state.rows).toHaveLength(0);
    revoked.dispose();
});

it('revokes active readers and ignores late completions without deleting a successor', async () => {
    let finish!: (value: { rows: { title: string }[] }) => void;
    const read = vi.fn((_signal: AbortSignal) =>
        new Promise<{ rows: { title: string }[] }>(resolve => { finish = resolve; }));
    const old = subscribeSource('feed', read, 'permission');
    old.visible(true);
    discardSourceGrant('permission');
    expect(read.mock.calls[0]![0].aborted).toBe(true);
    finish({ rows: [{ title: 'revoked' }] });
    await Promise.resolve();
    expect(old.state.rows).toHaveLength(0);
    const next = subscribeSource('feed', read, 'permission');
    old.dispose();
    const other = subscribeSource('feed', read, 'permission');
    expect(other.state).toBe(next.state);
    expect(other.state.rows).toHaveLength(0);
    next.dispose();
    other.dispose();
});

it.each(['tool:', 'connector:'])('clears %s data on action failure and hidden logout', async prefix => {
    vi.useFakeTimers();
    const read = vi.fn().mockResolvedValue({ rows: [], values: { value: ['private'] } });
    const source = subscribeSource(prefix + 'resource', read, 'never-persist');
    source.visible(true);
    await vi.advanceTimersByTimeAsync(0);
    expect(source.state.values).toBeDefined();
    read.mockRejectedValueOnce(new Error('failed'));
    source.retry();
    await vi.advanceTimersByTimeAsync(0);
    expect(source.state.values).toBeUndefined();
    expect(source.state.error).not.toBe('');
    source.retry();
    await vi.advanceTimersByTimeAsync(0);
    source.visible(false);
    expect(source.state.values).toBeDefined();
    clearPrivateCaches();
    expect(source.state.values).toBeUndefined();
    source.visible(true);
    expect(read).toHaveBeenCalledTimes(3);
    source.dispose();
    const fresh = subscribeSource(prefix + 'resource', read, 'never-persist');
    expect(fresh.state.values).toBeUndefined();
    fresh.dispose();
});

it('only reserves the measured chat height for the matching width and message', () => {
    rememberHeight('one', 700, 242);
    rememberHeight('one', 0, 0);
    expect(previousHeight('one', 700)).toBe(242);
    expect(previousHeight('one', 350)).toBeUndefined();
    expect(previousHeight('two', 700)).toBeUndefined();
    for (let i = 0; i < 256; i++) rememberHeight(String(i), 700, 200);
    expect(previousHeight('one', 700)).toBeUndefined();
});
