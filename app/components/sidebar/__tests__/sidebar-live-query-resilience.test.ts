import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { computed, defineComponent, nextTick, ref } from 'vue';
import { shallowMount, type VueWrapper } from '@vue/test-utils';
import SideBar from '../SideBar.vue';
import SidebarProjectsPage from '../SidebarProjectsPage.vue';
import SidebarProjectExplorer from '../SidebarProjectExplorer.vue';

import { createHookEngine } from '~/core/hooks/hooks';
import { createTypedHookEngine } from '~/core/hooks/typed-hooks';
import { setHookEngine } from '~/core/hooks/useHooks';

vi.mock('#imports', async load => ({
    ...await load<Record<string, unknown>>(), useRuntimeConfig: () => ({ public: { ssrAuthEnabled: false } }),
}));

type Observer = { next(value: unknown): void; error(cause: Error): void };
const observers: Observer[] = [];
const workspace = vi.fn();
const db = {};
vi.mock('dexie', async load => ({
    ...await load<typeof import('dexie')>(),
    liveQuery: () => ({ subscribe(observer: Observer) {
        observers.push(observer);
        return { unsubscribe: vi.fn() };
    } }),
}));
vi.mock('~/db/client', async load => ({
    ...await load<typeof import('~/db/client')>(),
    getDb: () => db, getWorkspaceGeneration: () => 1,
    subscribeActiveWorkspaceDb(callback: () => void) { workspace.mockImplementation(callback); return vi.fn(); },
}));
vi.mock('~/utils/projects/operation', () => ({ captureProjectOperation: () => ({ db, writable: true }) }));
vi.mock('~/db/explorer', async load => ({
    ...await load<typeof import('~/db/explorer')>(), importPreviewExplorerRecords: async () => {},
}));
vi.mock('~/composables/auth/useSessionContext', () => ({
    useSessionContext: () => ({ data: ref(null), refresh: vi.fn() }),
    getCachedSessionContext: () => null, getCachedSessionPayload: () => null,
}));
vi.mock('~/composables/useIcon', () => ({ useIcon: (name: string) => ref(name) }));
vi.mock('~/composables/useOr3Config', () => ({
    useOr3Config: () => ({ features: { documents: { enabled: true } } }),
}));
vi.mock('~/composables/useThemeResolver', () => ({ useThemeOverrides: () => computed(() => ({})) }));
vi.mock('~/composables/search/useCommandPalette', () => ({
    useCommandPalette: () => ({ open: vi.fn() }), ensurePaletteHostContext: vi.fn(),
}));
vi.mock('~/composables/sidebar/useActiveSidebarPage', () => ({
    useActiveSidebarPage: () => ({ activePageId: ref('sidebar-home'), resetToDefault: vi.fn(), setActivePage: vi.fn() }),
}));
vi.mock('~/composables/sidebar/useSidebarProjectDisplay', () => ({
    useSidebarProjectDisplay: () => ({ displayProjects: ref([]) }),
}));
vi.mock('~/composables/sidebar/useProjectSidebar', () => ({
    useProjectSidebar: () => ({ syncProjectLocation: vi.fn(), projectId: ref(''), returnTo: ref('home'), settingsRequest: ref(null) }),
}));
vi.mock('~/utils/chat/tool-registry', () => ({ useToolRegistry: () => ({ listTools: ref([]) }) }));
vi.mock('~/composables/chat/useModelStore', () => ({ useModelStore: () => ({ catalog: ref([]), favoriteModels: ref([]) }) }));

const Content = defineComponent({
    props: ['items', 'docs', 'projects', 'observeSearchRows', 'readError', 'retryReads'],
    setup(props) {
        props.observeSearchRows('threads');
        props.observeSearchRows('documents');
    },
    emits: ['update:sidebar-query'],
    template: '<div />',
});
let wrapper: VueWrapper;
beforeEach(() => {
    setHookEngine(createTypedHookEngine(createHookEngine()));
    observers.length = 0;
    vi.useFakeTimers();
    vi.stubGlobal('useIcon', (name: string) => ref(name));
});
afterEach(() => {
    wrapper?.unmount();
    vi.useRealTimers();
    vi.unstubAllGlobals();
});
const fail = (index: number) => observers[index]!.error(new Error('Temporary failure'));

it('retries each search independently, preserves rows and cancels on workspace change', async () => {
    wrapper = shallowMount(SideBar, { global: { stubs: { SidebarSideNavContent: Content, SidebarSideNavContentCollapsed: true, SidebarSideMobileBottomNav: true } } });
    const view = wrapper.getComponent(Content);
    view.vm.$emit('update:sidebar-query', 'chat');
    await nextTick();
    expect(observers).toHaveLength(4);
    observers[1]!.next([{ id: 'thread' }]);
    observers[2]!.next([{ id: 'doc' }]);
    observers[3]!.next([{ id: 'project' }]);
    fail(1);
    vi.advanceTimersByTime(179);
    await nextTick();
    expect(observers).toHaveLength(4);
    expect(view.props('items')).toEqual([{ id: 'thread' }]);
    vi.advanceTimersByTime(1);
    expect(observers).toHaveLength(5);
    fail(4);
    fail(2);
    fail(3);
    vi.advanceTimersByTime(180);
    expect(observers).toHaveLength(7);
    expect(view.props('docs')).toEqual([{ id: 'doc' }]);
    expect(view.props('projects')).toEqual([{ id: 'project' }]);
    workspace();
    vi.advanceTimersByTime(3000);
    expect(observers).toHaveLength(10);
    fail(9);
    wrapper.unmount();
    vi.advanceTimersByTime(3000);
    expect(observers).toHaveLength(10);
});

it('offers manual project recovery only after both retries, without an empty state', async () => {
    wrapper = shallowMount(SidebarProjectsPage, { global: { directives: { theme: {} }, stubs: {
        USelectMenu: true, USelect: true, USwitch: true,
        UButton: { template: '<button><slot /></button>' },
        SidebarEmptyState: { props: ['title'], template: '<p>{{ title }}</p>' },
    } } });
    for (const delay of [180, 600]) {
        const count = observers.length;
        fail(count - 1);
        vi.advanceTimersByTime(delay - 1);
        await nextTick();
        expect(wrapper.text()).not.toContain('Try again');
        expect(wrapper.text()).not.toContain('No projects yet');
        expect(observers).toHaveLength(count);
        vi.advanceTimersByTime(1);
        expect(observers).toHaveLength(count + 1);
    }
    fail(2);
    await nextTick();
    expect(wrapper.text()).not.toContain('No projects yet');
    await wrapper.findAll('button').find(button => button.text() === 'Try again')!.trigger('click');
    expect(observers).toHaveLength(4);
    observers[3]!.next({ list: [], current: null, threads: [], docs: [], all: [], files: [] });
    await nextTick();
    expect(wrapper.text()).toContain('No projects yet');
});

it('retries folders and content independently and disposes both pending timers', () => {
    wrapper = shallowMount(SidebarProjectExplorer, { props: {
        projectId: 'a', projectName: 'A', documentsEnabled: true, compact: true,
    } });
    expect(observers).toHaveLength(2);
    fail(0);
    vi.advanceTimersByTime(180);
    expect(observers).toHaveLength(3);
    fail(2);
    fail(1);
    vi.advanceTimersByTime(180);
    expect(observers).toHaveLength(4);
    fail(3);
    wrapper.unmount();
    vi.advanceTimersByTime(600);
    expect(observers).toHaveLength(4);
});

it('allows manual search recovery while keeping the last good result', async () => {
    wrapper = shallowMount(SideBar, { global: { stubs: { SidebarSideNavContent: Content, SidebarSideNavContentCollapsed: true, SidebarSideMobileBottomNav: true } } });
    const view = wrapper.getComponent(Content);
    view.vm.$emit('update:sidebar-query', 'chat');
    await nextTick();
    observers[1]!.next([{ id: 'thread' }]);
    fail(1);
    for (const delay of [180, 600, 1500]) {
        vi.advanceTimersByTime(delay);
        fail(observers.length - 1);
    }
    await nextTick();
    expect(view.props('readError')).toContain('search');
    expect(view.props('items')).toEqual([{ id: 'thread' }]);
    const count = observers.length;
    view.props('retryReads')();
    await nextTick();
    expect(observers.length).toBeGreaterThan(count);
    expect(view.props('readError')).toBe('');
});
