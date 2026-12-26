import { afterEach, expect, it, vi } from 'vitest';
import { usePinnedItems } from '../usePinnedItems';

type Observer = { next(rows: unknown): void; error(cause: Error): void };
const observers: Observer[] = [];
const db = {};
let generation = 1;
let switchWorkspace: () => void;
vi.mock('~/db/client', () => ({
    getDb: () => db,
    getWorkspaceGeneration: () => generation,
    subscribeActiveWorkspaceDb: (callback: () => void) => { switchWorkspace = callback; },
}));
vi.mock('~/utils/sidebar/pins', () => ({ pinKey: String }));
vi.mock('dexie', () => ({
    liveQuery: () => ({ subscribe(observer: Observer) {
        observers.push(observer);
        return { unsubscribe: vi.fn() };
    } }),
}));
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

it('shares one subscription, resets on success, warns once on exhaustion and drops stale retries', () => {
    vi.useFakeTimers();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const pins = usePinnedItems();
    usePinnedItems();
    const fail = () => observers.at(-1)!.error(new Error('private'));
    const recover = () => observers.at(-1)!.next({ live: [{ id: 'a' }], resolved: [{ id: 'a' }] });
    recover();
    expect(vi.getTimerCount()).toBe(0);
    expect(observers).toHaveLength(1);
    for (const delay of [180, 600, 1500, 180, 600, 1500]) {
        const count = observers.length;
        fail();
        vi.advanceTimersByTime(delay - 1);
        expect(observers).toHaveLength(count);
        expect(pins.items.value).toEqual([{ id: 'a' }]);
        vi.advanceTimersByTime(1);
        expect(observers).toHaveLength(count + 1);
        if (count === 3) recover();
    }
    expect(warn).not.toHaveBeenCalled();
    fail();
    expect(warn).toHaveBeenCalledWith('[sidebar] Pinned items read failed', 'Error');
    expect(vi.getTimerCount()).toBe(0);
    expect(pins.readFailed.value).toBe(true);
    pins.retry();
    recover();
    expect(pins.readFailed.value).toBe(false);
    switchWorkspace();
    fail();
    generation++;
    switchWorkspace();
    expect(pins.items.value).toEqual([]);
    expect(vi.getTimerCount()).toBe(0);
    fail();
    generation++;
    vi.advanceTimersByTime(180);
    expect(observers).toHaveLength(10);
});
