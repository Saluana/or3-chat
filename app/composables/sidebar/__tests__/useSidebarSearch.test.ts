import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { defineComponent, h, ref, shallowRef, type Ref } from 'vue';
import { mount, type VueWrapper } from '@vue/test-utils';
import type { Thread, Project, Post } from '~/db';
import { subscribeActiveWorkspaceDb } from '~/db/client';
import { buildIndex, createDb, searchWithIndex } from '~/core/search/orama';
import { useSidebarSearch } from '../useSidebarSearch';

vi.mock('~/db/client', () => ({
    getWorkspaceGeneration: () => 1,
    subscribeActiveWorkspaceDb: vi.fn(() => () => {}),
}));

// Real Orama indexing and search; these wrappers only count the real calls
// (and hold a real build or search open when testing races).
vi.mock('~/core/search/orama', async (importOriginal) => {
    const actual = await importOriginal<typeof import('~/core/search/orama')>();
    return { ...actual, createDb: vi.fn(actual.createDb), buildIndex: vi.fn(actual.buildIndex), searchWithIndex: vi.fn(actual.searchWithIndex) };
});

// Only workspace lifecycle is isolated.
// Failure cases: an older row changes below a newer row's timestamp,
// membership changes while the count and maximum timestamp stay constant,
// a change lands while an earlier build is still running (its debounced
// trigger is skipped as busy), and unchanged data must not rebuild.
// Keep an existing match so substring fallback cannot hide a stale index.
let wrapper: VueWrapper | undefined;
beforeEach(() => { vi.mocked(createDb).mockClear(); vi.mocked(buildIndex).mockClear(); vi.mocked(searchWithIndex).mockClear(); });
afterEach(() => { wrapper?.unmount(); wrapper = undefined; vi.restoreAllMocks(); });
function setup(
    threads: Ref<Thread[]> = ref<Thread[]>([
        { id: 'newer', title: 'orchid reference', updated_at: 100 } as Thread,
        { id: 'older', title: 'unrelated subject', updated_at: 1 } as Thread,
    ])
) {
    let search!: ReturnType<typeof useSidebarSearch>;
    wrapper = mount(defineComponent({
        setup() {
            search = useSidebarSearch(threads, ref<Project[]>([]), ref<Post[]>([]));
            return () => h('div');
        },
    }));
    return { threads, search };
}

describe('sidebar search index invalidation', () => {
    it('hides the old workspace while the sidebar awaits its replacement rows', async () => {
        const { threads, search } = setup(shallowRef<Thread[]>([
            { id: 'shared', title: 'old workspace orchid', updated_at: 1 } as Thread,
        ]));
        search.query.value = 'orchid';
        await search.runSearch();
        expect(search.threadResults.value.map(row => row.title)).toEqual(['old workspace orchid']);

        const changeWorkspace = vi.mocked(subscribeActiveWorkspaceDb).mock.lastCall![0];
        changeWorkspace({ oldWorkspaceId: 'a', newWorkspaceId: 'b', generation: 2 });
        expect(search.threadResults.value).toEqual([]);
        await search.runSearch();
        expect(search.threadResults.value).toEqual([]);
        threads.value = [{ id: 'shared', title: 'new workspace orchid', updated_at: 1 } as Thread];
        await search.runSearch();
        expect(search.threadResults.value.map(row => row.title)).toEqual(['new workspace orchid']);
    });

    it('retires in-place renamed and deleted matches before a rebuild completes', async () => {
        const { threads, search } = setup();
        search.query.value = 'orchid'; await search.runSearch();
        expect(search.threadResults.value.map(row => row.id)).toEqual(['newer']);
        threads.value[0]!.title = 'cobalt';
        await vi.waitFor(() => expect(search.threadResults.value).toEqual([]));
        threads.value[1]!.title = 'orchid';
        await vi.waitFor(() => expect(search.threadResults.value.map(row => row.id)).toEqual(['older']));
        threads.value[1]!.deleted = true;
        await vi.waitFor(() => expect(search.threadResults.value).toEqual([]));
    });

    it('does not warn when an ordinary search has no matches', async () => {
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
        const { search } = setup();
        await search.rebuild();
        search.query.value = 'unmatched-query';
        await search.runSearch();
        expect(search.threadResults.value).toEqual([]);
        expect(warn).not.toHaveBeenCalled();
    });

    it.each(['clear', 'replace'] as const)('does not apply a pending result after the query changes (%s)', async (change) => {
        const real = await vi.importActual<typeof import('~/core/search/orama')>('~/core/search/orama');
        const { search } = setup();
        await search.rebuild();
        let release!: () => void;
        const held = new Promise<void>(resolve => { release = resolve; });
        vi.mocked(searchWithIndex).mockImplementationOnce(async (...args) => {
            await held;
            return real.searchWithIndex(...args);
        });
        search.query.value = 'orchid';
        const pending = search.runSearch();
        await vi.waitFor(() => expect(searchWithIndex).toHaveBeenCalled());
        search.query.value = change === 'clear' ? '' : 'unrelated';
        if (change === 'clear') await search.runSearch();
        release();
        await pending;
        expect(search.threadResults.value.map(row => row.id)).toEqual(['newer', 'older']);
        if (change === 'replace') {
            await search.runSearch();
            expect(search.threadResults.value.map(row => row.id)).toEqual(['older']);
        }
    });

    it.each(['create', 'build'] as const)('keeps substring search usable after an index %s failure and recovers on retry', async (stage) => {
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
        const { search } = setup();
        const operation = stage === 'create' ? vi.mocked(createDb) : vi.mocked(buildIndex);
        operation.mockRejectedValueOnce(new Error('Index unavailable'));
        search.query.value = 'orchid';
        await expect(search.runSearch()).resolves.toBeUndefined();
        expect(search.threadResults.value.map(row => row.id)).toEqual(['newer']);
        expect(warn).toHaveBeenCalled();
        await search.rebuild();
        await search.runSearch();
        expect(search.ready.value).toBe(true);
        expect(search.threadResults.value.map(row => row.id)).toEqual(['newer']);
    });

    it('indexes title changes even when another record has a newer timestamp', async () => {
        const { threads, search } = setup();
        await search.rebuild();
        threads.value = [threads.value[0]!, { ...threads.value[1]!, title: 'orchid notes', updated_at: 2 }];
        await search.rebuild();
        search.query.value = 'orchid';
        await search.runSearch();
        expect(search.threadResults.value.map(row => row.id)).toEqual(['newer', 'older']);
    });

    it('indexes replacement rows without requiring a changed count or newest timestamp', async () => {
        const { threads, search } = setup();
        await search.rebuild();
        threads.value = [threads.value[0]!, { id: 'replacement', title: 'orchid plans', updated_at: 2 } as Thread];
        await search.rebuild();
        search.query.value = 'orchid';
        await search.runSearch();
        expect(search.threadResults.value.map(row => row.id)).toEqual(['newer', 'replacement']);
    });

    it('does not rebuild when the indexed fields are unchanged', async () => {
        const { threads, search } = setup();
        await search.rebuild();
        threads.value = threads.value.map(row => ({ ...row }));
        await search.rebuild();
        expect(createDb).toHaveBeenCalledTimes(1);
    });

    it('indexes a change that lands while an earlier build outlasts the rebuild debounce', async () => {
        const real = await vi.importActual<typeof import('~/core/search/orama')>('~/core/search/orama');
        const { threads, search } = setup();
        // Hold the first build open past the 300 ms debounce so the rebuild the
        // change triggers finds the index busy and is skipped.
        vi.mocked(buildIndex).mockImplementationOnce(async (db, docs) => {
            await new Promise(resolve => setTimeout(resolve, 350));
            return real.buildIndex(db, docs);
        });
        const building = search.rebuild();
        threads.value = [threads.value[0]!, { ...threads.value[1]!, title: 'orchid notes' }];
        await building;
        search.query.value = 'orchid';
        await vi.waitFor(async () => {
            await search.runSearch();
            expect(search.threadResults.value.map(row => row.id)).toEqual(['newer', 'older']);
        }, { timeout: 3000 });
    });
});
