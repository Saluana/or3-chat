import { afterEach, expect, it, vi } from 'vitest';
import { rememberPilot, resolvePilot } from '../shop-install';

afterEach(() => vi.unstubAllGlobals());

it('only accepts a remembered test workspace after fresh admin verification', async () => {
    const store = new Map<string, string>();
    vi.stubGlobal('localStorage', { getItem: store.get.bind(store), setItem: store.set.bind(store), removeItem: store.delete.bind(store) });
    const pilot = { id: 'pilot', name: 'Test' };
    const request = vi.fn().mockResolvedValueOnce(pilot).mockResolvedValueOnce(null)
        .mockResolvedValueOnce({ ...pilot, id: 'customer' }).mockRejectedValueOnce(Error('denied'));
    vi.stubGlobal('$fetch', request);
    rememberPilot(pilot.id);
    expect(await resolvePilot()).toEqual(pilot);
    expect(await resolvePilot()).toBeNull();
    expect(await resolvePilot()).toBeNull();
    expect(await resolvePilot(pilot.id)).toBeNull();
    rememberPilot(null);
    expect(await resolvePilot()).toBeNull();
    expect(request).toHaveBeenCalledTimes(4);
});
