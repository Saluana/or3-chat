import { afterEach, expect, it, vi } from 'vitest';
import type { ShopPluginDetails } from '~~/shared/shop/view';
import { shopDetailsCache } from '../shop-details-cache';

function details(pluginId: string, version = '1', mediaPending = false) {
    return {
        plugin: { kind: 'plugin', pluginId, version, listed: true, listedAt: 1, offerRevision: 1 },
        mediaPending, detailsAvailable: true, description: 'About ' + pluginId, screenshots: [],
    } as unknown as ShopPluginDetails;
}

afterEach(() => { vi.useRealTimers(); });

it('shares pending hero media with the same listing but keeps versioned terms separate', async () => {
    const read = vi.fn(async (id: string) => details(id));
    const cache = shopDetailsCache(read);
    const [hero, panel] = await Promise.all([cache.media('a'), cache.media('a', details('a').plugin)]);
    expect(read).toHaveBeenCalledOnce();
    expect(hero).toEqual(panel);
    cache.remember(details('a', '1', true));
    expect(cache.get('a')?.description).toBe('About a');
    cache.remember(details('a', '2', true));
    expect(cache.get('a')).toBeUndefined();
    await expect(cache.media('a', details('a', '2').plugin)).rejects.toThrow(/changed/);
    expect(cache.get('a')).toBeUndefined();
});

it('does not repopulate a pane after access, workspace, or library invalidation', async () => {
    const cache = shopDetailsCache(async id => details(id));
    const a = cache.media('a');
    const b = cache.media('b');
    cache.forget('a');
    cache.clear();
    expect((await Promise.allSettled([a, b])).map(row => row.status)).toEqual(['rejected', 'rejected']);
    expect(cache.ready.size).toBe(0);
});

it('drops failed media, old entries and expired details', async () => {
    vi.useFakeTimers();
    const cache = shopDetailsCache(async id => details(id));
    cache.remember({ ...details('failed'), detailsAvailable: false });
    expect(cache.get('failed')).toBeUndefined();
    for (let n = 0; n < 26; n++) cache.remember(details(String(n)));
    expect(cache.ready.size).toBe(24);
    expect(cache.get('0')).toBeUndefined();
    expect(cache.get('25')).toBeTruthy();
    vi.advanceTimersByTime(60_001);
    expect(cache.get('25')).toBeUndefined();
});
