import { enableAutoUnmount, flushPromises, mount } from '@vue/test-utils';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import WorkspaceManager from '../WorkspaceManager.vue';

const api = { create: vi.fn(), setActive: vi.fn(), remove: vi.fn(), list: vi.fn() };
const add = vi.fn();
const reload = vi.fn();
const refresh = vi.fn();
const warning = vi.fn();
const workspace = { id: 'other', name: 'Other', isActive: false };
vi.mock('~/core/workspace/composables', () => ({ useWorkspaceApi: () => api }));
vi.mock('~/db/kv', () => ({ getKvByName: vi.fn(), setKvByName: vi.fn() }));
vi.mock('~/composables/useThemeResolver', () => ({ useThemeOverrides: () => ({ value: {} }) }));
vi.mock('~/composables/workspace/useWorkspaceManager', () => ({ workspaceSwitchWarning: () => warning() }));
vi.mock('~/composables/auth/useSessionContext', () => ({
    useSessionContext: () => ({
        data: { value: { session: { authenticated: true, user: { id: 'owner' }, workspace: { id: 'old' } } } },
        refresh,
    }),
}));
vi.mock('~/composables/workspace/useWorkspaceLegacyImport', () => ({
    useWorkspaceLegacyImport: () => ({ destination: { value: null }, legacyStats: {}, legacyHasData: false, loadLegacyStats: vi.fn() }),
}));
enableAutoUnmount(afterEach);
beforeEach(() => {
    vi.clearAllMocks();
    vi.stubGlobal('useToast', () => ({ add }));
    vi.stubGlobal('reloadNuxtApp', reload);
    vi.stubGlobal('refreshNuxtData', vi.fn());
    vi.stubGlobal('useRuntimeConfig', () => ({ public: {} }));
    vi.stubGlobal('confirm', () => true);
    api.create.mockResolvedValue({ id: 'new' });
    api.list.mockResolvedValue([]);
});
afterEach(() => vi.unstubAllGlobals());

async function mountManager() {
    const wrapper = mount(WorkspaceManager, { global: { stubs: { UButton: true, UInput: true, UTextarea: true, USelectMenu: true, USelect: true, UIcon: true } } });
    await flushPromises();
    return wrapper.vm as unknown as {
        createName: string;
        createWorkspace(): Promise<void>;
        selectWorkspace(value: typeof workspace): Promise<void>;
        deleteWorkspace(value: typeof workspace): Promise<void>;
    };
}

it('never displays or caches a gateway list attributed to another account', async () => {
    const { GatewayWorkspaceApi } = await import('~/core/workspace/gateway-workspace-api');
    const { setKvByName } = await import('~/db/kv');
    const fetch = vi.fn().mockResolvedValue({ accountId: 'other', workspaces: [workspace] });
    vi.stubGlobal('$fetch', fetch);
    const bound = vi.fn((owner: string) => new GatewayWorkspaceApi(owner));
    Object.assign(api, { forAccount: bound });
    try {
        const vm = await mountManager();
        expect(bound).toHaveBeenCalledWith('owner');
        expect(fetch).toHaveBeenCalledWith('/api/workspaces', expect.objectContaining({ headers: { 'x-or3-account-id': 'owner' } }));
        expect(vm).toMatchObject({ workspaces: [] });
        expect(setKvByName).not.toHaveBeenCalled();
    } finally { Reflect.deleteProperty(api, 'forAccount'); }
});

it('keeps the workspace open when the durability check fails', async () => {
    const vm = await mountManager();
    warning.mockResolvedValueOnce('Wait for attachments');
    await vm.selectWorkspace(workspace);
    expect(api.setActive).not.toHaveBeenCalled();
    expect(reload).not.toHaveBeenCalled();
    expect(add).toHaveBeenCalledWith(expect.objectContaining({ description: 'Wait for attachments' }));
});

it.each([
    ['createWorkspace', 'Workspace created'],
    ['selectWorkspace', 'Active workspace changed'],
    ['deleteWorkspace', 'Workspace deleted'],
] as const)('offers reload when %s commits before refresh fails', async (action, title) => {
    const vm = await mountManager();
    vm.createName = 'New';
    refresh.mockRejectedValueOnce(new Error('offline'));
    await vm[action](workspace);
    expect(refresh).toHaveBeenCalled();
    expect(add).toHaveBeenCalledOnce();
    expect(add).toHaveBeenCalledWith(expect.objectContaining({ title, description: expect.stringMatching(/server.*reload/i) }));
    add.mock.calls[0]![0].actions[0].onClick();
    expect(reload).toHaveBeenCalledOnce();
});
