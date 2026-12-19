import { mount, type VueWrapper } from '@vue/test-utils';
import { ref } from 'vue';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { readFamilyPage } from '~/utils/sidebar/thread-families';
import { usePaginatedSidebarItems } from '../usePaginatedSidebarItems';

type Query = { read(): Promise<unknown>; next(value: unknown): void; error(cause: Error): void };
const queries: Query[] = [];
const batch = vi.fn();
const individual = vi.fn();
const native = {};
const db = {
    backendDB: () => native,
    isOpen: vi.fn(() => true),
    close: vi.fn(),
    kv: { where: () => ({ anyOf: () => ({ toArray: batch }) }) },
};
let switchWorkspace: () => void;
vi.mock('~/db/client', () => ({
    getDb: () => db, getWorkspaceGeneration: () => 1,
    subscribeActiveWorkspaceDb: (callback: () => void) => { switchWorkspace = callback; return vi.fn(); },
}));
vi.mock('~/db/kv', () => ({ getKvByName: (...args: unknown[]) => individual(...args) }));
vi.mock('~/core/hooks/useHooks', () => ({ useHooks: () => ({ hasFilter: () => false }) }));
vi.mock('~/utils/sidebar/thread-families', () => ({
    threadToSidebar: vi.fn(), documentToSidebar: vi.fn(), FAMILY_PAGE_SIZE: 50,
    familyExpansionPreferenceName: String, createFamilyFallback: vi.fn(),
    readFamilyPage: vi.fn(async () => ({ items: [{ id: 'a', family: { rootId: 'a' } }, { id: 'b', family: { rootId: 'b' } }], hasMore: false })),
}));
vi.mock('dexie', () => ({
    liveQuery: (read: Query['read']) => ({ subscribe(observer: Query) {
        queries.push({ ...observer, read });
        return { unsubscribe: vi.fn() };
    } }),
}));
let wrapper: VueWrapper;
let history: ReturnType<typeof usePaginatedSidebarItems>;
const activeIds = ref<string[]>([]);
beforeEach(() => {
    vi.useFakeTimers();
    queries.length = 0;
    activeIds.value = [];
    wrapper = mount({ setup() { history = usePaginatedSidebarItems({ activeIds }); return () => null; } });
});
afterEach(() => { wrapper.unmount(); vi.useRealTimers(); vi.clearAllMocks(); });

it('keeps first load pending through all retries and supports manual recovery', async () => {
    for (const delay of [180, 600, 1500]) {
        const count = queries.length;
        queries.at(-1)!.error(new Error());
        vi.advanceTimersByTime(delay - 1);
        expect(history.loading.value).toBe(true);
        expect(history.readFailed.value).toBe(false);
        expect(queries).toHaveLength(count);
        vi.advanceTimersByTime(1);
        expect(queries).toHaveLength(count + 1);
    }
    queries.at(-1)!.error(new Error());
    expect(history.readFailed.value).toBe(true);
    expect(history.loading.value).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
    history.reset();
    batch.mockResolvedValueOnce([]);
    const query = queries.at(-1)!;
    query.next(await query.read());
    expect(history.items.value).toHaveLength(2);
    expect(history.readFailed.value).toBe(false);
    expect(individual).not.toHaveBeenCalled();
    expect(batch).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
});

it('leaves the connection alone on healthy reads', async () => {
    const first = queries[0]!;
    batch.mockResolvedValueOnce([]);
    first.next(await first.read());
    expect(db.isOpen).not.toHaveBeenCalled();
    expect(db.close).not.toHaveBeenCalled();
    expect(history.items.value).toHaveLength(2);
});

it.each([
    new DOMException('Connection to Indexed Database server lost', 'UnknownError'),
    { inner: new DOMException('Database connection is closing', 'InvalidStateError') },
])('resets a dropped WebKit connection and recovers history on retry (%#)', async cause => {
    const first = queries[0]!;
    vi.mocked(readFamilyPage).mockRejectedValueOnce(cause);
    await first.read().then(first.next, first.error);
    expect(db.isOpen).toHaveBeenCalledTimes(1);
    expect(db.close).toHaveBeenCalledExactlyOnceWith({ disableAutoOpen: false });
    vi.advanceTimersByTime(180);
    batch.mockResolvedValueOnce([]);
    const retry = queries[1]!;
    retry.next(await retry.read());
    expect(history.items.value.map(row => row.id)).toEqual(['a', 'b']);
    expect(history.readFailed.value).toBe(false);
    expect(history.loading.value).toBe(false);
    expect(db.close).toHaveBeenCalledTimes(1);
});

it('isolates broken batch and individual preferences from history', async () => {
    batch.mockRejectedValueOnce(new Error());
    individual.mockRejectedValueOnce(new Error()).mockResolvedValueOnce({ name: 'b', value: 'false' });
    const query = queries[0]!;
    query.next(await query.read());
    expect(individual).toHaveBeenCalledTimes(2);
    expect(history.items.value.map(row => row.id)).toEqual(['a', 'b']);
    expect(queries).toHaveLength(1);
});

it('bounds highlight retries separately and cancels pending reads on switch and unmount', async () => {
    activeIds.value = ['a'];
    await wrapper.vm.$nextTick();
    queries[1]!.error(new Error());
    vi.advanceTimersByTime(249);
    expect(queries).toHaveLength(2);
    vi.advanceTimersByTime(1);
    queries[2]!.error(new Error());
    expect(vi.getTimerCount()).toBe(0);
    queries[0]!.error(new Error());
    switchWorkspace();
    expect(vi.getTimerCount()).toBe(0);
    queries[3]!.error(new Error());
    queries[4]!.error(new Error());
    expect(vi.getTimerCount()).toBe(2);
    wrapper.unmount();
    expect(vi.getTimerCount()).toBe(0);
});

it('waits for readiness before its first read, then reads once with the known exclusions', async () => {
    const ready = ref(false);
    const excludedIds = ref({ thread: new Set<string>(), document: new Set<string>() });
    let gated!: ReturnType<typeof usePaginatedSidebarItems>;
    const count = queries.length;
    const host = mount({ setup() {
        gated = usePaginatedSidebarItems({ ready, excludedIds });
        return () => null;
    } });
    try {
        expect(queries).toHaveLength(count);
        expect(gated.loading.value).toBe(true);
        expect(gated.loaded.value).toBe(false);
        // Pins arrive: exclusions and readiness change together.
        excludedIds.value = { thread: new Set(['pinned']), document: new Set<string>() };
        ready.value = true;
        await host.vm.$nextTick();
        expect(queries).toHaveLength(count + 1);
        batch.mockResolvedValueOnce([]);
        const query = queries.at(-1)!;
        query.next(await query.read());
        expect(vi.mocked(readFamilyPage).mock.lastCall?.[1].filter.excludedIds?.thread.has('pinned')).toBe(true);
        expect(gated.loaded.value).toBe(true);
        expect(gated.loading.value).toBe(false);
    } finally {
        host.unmount();
    }
});
