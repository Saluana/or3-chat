import { afterEach, expect, it, vi } from 'vitest';
import { isServerRouteAvailable, setServerRouteAvailable } from '../server-route';

afterEach(() => vi.unstubAllGlobals());

it('never accesses Node Web Storage while rendering a server route', () => {
    const getItem = vi.fn(() => { throw new Error('unable to open database file'); });
    const setItem = vi.fn(() => { throw new Error('unable to open database file'); });
    vi.stubGlobal('window', undefined);
    vi.stubGlobal('localStorage', { getItem, setItem });
    expect(isServerRouteAvailable()).toBe(false);
    setServerRouteAvailable(true);
    expect(getItem).not.toHaveBeenCalled();
    expect(setItem).not.toHaveBeenCalled();
});

it('treats an unavailable browser cache as a cache miss', () => {
    vi.stubGlobal('window', {});
    vi.stubGlobal('localStorage', {
        getItem: () => { throw new Error('unavailable'); },
        setItem: () => { throw new Error('unavailable'); },
    });
    expect(isServerRouteAvailable()).toBe(true);
    expect(() => setServerRouteAvailable(false)).not.toThrow();
});
