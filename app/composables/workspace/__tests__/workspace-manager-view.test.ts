import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { flushPromises, mount } from '@vue/test-utils';
import { ref } from 'vue';
import WorkspaceManager from '~/plugins/workspaces/WorkspaceManager.vue';

const api = { list: vi.fn(), remove: vi.fn() };
const toast = vi.fn();
const get = vi.fn();
const set = vi.fn();
const refresh = vi.fn();
const session = ref({ authenticated: true, user: { id: 'alice' }, workspace: { id: 'a', name: 'Alpha' }, role: 'owner' });
const data = ref({ session, appAccessAllowed: true });
const workspace = { id: 'a', name: 'Alpha', role: 'owner', createdAt: 1, isActive: true };
const other = { ...workspace, id: 'b', name: 'Bravo', isActive: false };

vi.mock('~/core/workspace/composables', () => ({ useWorkspaceApi: () => api }));
vi.mock('~/composables/useThemeResolver', () => ({ useThemeOverrides: () => ref({}) }));
vi.mock('~/composables/auth/useSessionContext', () => ({ useSessionContext: () => ({ data }) }));
vi.mock('~/composables/workspace/useWorkspaceManager', () => ({ workspaceSwitchWarning: async () => undefined }));
vi.mock('~/composables/workspace/useWorkspaceManagerSession', () => ({
    useWorkspaceManagerSession: () => ({
        refreshSessionAfterWorkspaceRemoval: refresh,
        publishCurrentActiveWorkspaceRevision: vi.fn(),
        notifyOtherTabsAuthSessionChanged: vi.fn(),
    }),
}));
vi.mock('~/db/kv', () => ({
    getKvByName: (...args: unknown[]) => get(...args),
    setKvByName: (...args: unknown[]) => set(...args),
}));
vi.mock('~/db/client', () => ({
    getDefaultDb: () => ({}),
    getActiveWorkspaceId: () => 'a',
    getWorkspaceGeneration: () => 1,
    subscribeActiveWorkspaceDb: () => () => {},
    getDb: () => ({}),
}));
vi.mock('~/composables/workspace/useWorkspaceLegacyImport', () => ({
    useWorkspaceLegacyImport: () => ({
        destination: ref(null), legacyStats: ref({ threads: 1, messages: 1, projects: 0 }),
        legacyHasData: ref(true), loadLegacyStats: vi.fn(),
    }),
}));

function render() {
    return mount(WorkspaceManager, { global: { stubs: {
        UButton: { template: '<button><slot /></button>' },
        UInput: true, UTextarea: true, USelectMenu: true,
    } } });
}

beforeEach(() => {
    vi.resetAllMocks();
    session.value.user.id = 'alice';
    vi.stubGlobal('useToast', () => ({ add: toast }));
    vi.stubGlobal('useRuntimeConfig', () => ({ public: { ssrAuthEnabled: true } }));
    vi.stubGlobal('refreshNuxtData', vi.fn());
    vi.stubGlobal('reloadNuxtApp', vi.fn());
    vi.spyOn(window, 'confirm').mockReturnValue(true);
});

afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
});

it('removes a deleted workspace from display and storage even if the next list fails, and supports retry', async () => {
    api.list.mockResolvedValueOnce([workspace, other]).mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce([workspace]);
    const wrapper = render();
    try {
        await flushPromises();
        await wrapper.findAll('button').filter(button => button.text() === 'Delete')[1]!.trigger('click');
        await flushPromises();
        expect(api.remove).toHaveBeenCalledWith({ id: 'b' });
        expect(wrapper.text()).not.toContain('Bravo');
        expect(wrapper.text()).toContain('Alpha');
        expect(wrapper.text()).toContain('Could not refresh');
        expect(JSON.parse(set.mock.calls.at(-1)![1])).toEqual({ accountId: 'alice', activeId: 'a', workspaces: [workspace] });
        expect(toast).toHaveBeenCalledWith(expect.objectContaining({ title: 'Workspace deleted', color: 'warning' }));
        await wrapper.findAll('button').find(button => button.text() === 'Retry')!.trigger('click');
        await flushPromises();
        expect(wrapper.text()).not.toContain('Could not refresh');
        expect(wrapper.text()).toContain('Alpha');
    } finally { wrapper.unmount(); }
});

it('clears the active ID as soon as the last workspace is deleted even if session recovery fails', async () => {
    api.list.mockResolvedValueOnce([workspace]);
    refresh.mockRejectedValueOnce(new Error('offline'));
    const wrapper = render();
    try {
        await flushPromises();
        await wrapper.findAll('button').find(button => button.text() === 'Delete')!.trigger('click');
        await flushPromises();
        expect(JSON.parse(set.mock.calls.at(-1)![1])).toEqual({ accountId: 'alice', activeId: null, workspaces: [] });
        expect(wrapper.text()).not.toContain('Alpha');
        expect(toast).toHaveBeenCalledWith(expect.objectContaining({ title: 'Workspace deleted', color: 'warning' }));
    } finally { wrapper.unmount(); }
});

it('rejects a cache from another account and a late list from the previous account', async () => {
    get.mockResolvedValue({ value: JSON.stringify({ accountId: 'bob', workspaces: [other], activeId: 'b' }) });
    let release!: (list: unknown[]) => void;
    api.list.mockReturnValueOnce(new Promise(resolve => { release = resolve; })).mockResolvedValueOnce([]);
    const wrapper = render();
    try {
        await flushPromises();
        expect(wrapper.text()).not.toContain('Bravo');
        expect(wrapper.text()).not.toContain('No workspaces yet');
        session.value.user.id = 'bob';
        await flushPromises();
        release([workspace]);
        await flushPromises();
        expect(wrapper.text()).not.toContain('Alpha');
        expect(wrapper.text()).not.toContain('Bravo');
        expect(wrapper.text()).toContain('No workspaces yet');
        expect(set).toHaveBeenCalledOnce();
        expect(JSON.parse(set.mock.calls[0]![1])).toEqual({ accountId: 'bob', workspaces: [], activeId: null });
    } finally { wrapper.unmount(); }
});
