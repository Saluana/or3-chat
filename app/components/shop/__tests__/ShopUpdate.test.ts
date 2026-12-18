import { afterEach, expect, it, vi } from 'vitest';
import { flushPromises, mount } from '@vue/test-utils';
import { nextTick } from 'vue';
import { usePaneApps } from '~/composables/core/usePaneApps';
import { openInstalledPluginPane } from '~/composables/plugins/portable-pane';
import { requestWorkspacePluginReconcile } from '~/composables/plugins/workspace-plugin-coordinator';
import ShopActionButton from '../ShopActionButton.vue';
import type { ShopPlugin } from '~~/shared/shop/view';

vi.mock('~/components/plugins/PluginSetupPage.vue', () => ({ default: { template: '<div />' } }));
vi.mock('~/components/ui/AppModal.vue', () => ({ default: { template: '<div />' } }));
vi.mock('~/composables/auth/useSessionContext', () => ({ getCachedSessionContext: () => null, useSessionContext: () => ({
    data: { value: { session: { user: { id: 'user' }, workspace: { id: 'workspace' } } } },
}) }));
vi.mock('~/composables/shop/useShopNavigation', () => ({
    useShopChanges: () => ({ emit: vi.fn() }),
    useShopSessionVersion: () => ({ value: 0 }),
    useShopMutationVersion: () => ({ value: 0 }),
}));
vi.mock('~/composables/plugins/workspace-plugin-coordinator', () => ({ requestWorkspacePluginReconcile: vi.fn() }));
vi.mock('~/composables/plugins/portable-pane', () => ({ openInstalledPluginPane: vi.fn() }));

afterEach(() => {
    vi.clearAllMocks();
    vi.unstubAllGlobals();
});
const plugin: ShopPlugin = {
    kind: 'plugin', pluginId: 'or3-chat.tasks', name: 'OR3 Tasks', action: 'update-pending',
    summary: '', publisherName: 'OR3', category: 'utilities', categoryName: 'Utilities', tags: [], icon: {},
    listed: true, listedAt: 1, externalCostNote: null, featured: false, version: '0.3.0', license: 'MIT',
    permissions: [], portableClient: false, worksOffline: false, inLibrary: false, owned: false,
    enabledHere: false, planEndsAt: null, canManage: true, terms: { kind: 'free' }, offerRevision: 2,
};
function render(item: ShopPlugin) {
    return mount(ShopActionButton, { props: { plugin: item }, global: { stubs: {
        UButton: { template: '<button><slot /></button>' },
    } } });
}
it('points chat tools to chat settings without offering a pane or retrying startup', async () => {
    const tool = { ...plugin, pluginId: 'or3sal.clip-studio', name: 'Clip studio', action: 'open' as const,
        portableClient: false, permissions: ['tools.register.client', 'chat.tool.card', 'ai.provider', 'jobs.background'] };
    const wrapper = render(tool);
    expect(wrapper.find('button').exists()).toBe(false);
    expect(wrapper.get('[role="status"]').text()).toContain('Chat settings → Plugins & Connectors');
    await wrapper.setProps({ compact: true });
    expect(wrapper.find('button').exists()).toBe(false);
    expect(wrapper.text()).toBe('');
    expect(requestWorkspacePluginReconcile).not.toHaveBeenCalled();
    expect(openInstalledPluginPane).not.toHaveBeenCalled();
    await wrapper.setProps({ plugin: { ...tool, action: 'finish-setup' } });
    expect(wrapper.get('button').text()).toBe('Finish setup');
    wrapper.unmount();
});

it('can restart a delayed pane even when the plugin also provides chat tools', async () => {
    vi.useFakeTimers();
    const wrapper = render({ ...plugin, action: 'open', permissions: ['tools.register.client', 'ui.pane.register'] });
    try {
        expect(wrapper.text()).toContain('Starting the plugin pane');
        expect(wrapper.text()).not.toContain('Chat settings');
        expect(wrapper.find('button').exists()).toBe(false);
        await vi.advanceTimersByTimeAsync(10_000);
        expect(wrapper.get('button').text()).toBe('Try again');
        await wrapper.get('button').trigger('click');
        expect(requestWorkspacePluginReconcile).toHaveBeenCalledOnce();
        expect(wrapper.find('button').exists()).toBe(false);
        const pane = usePaneApps().registerPaneApp({ id: 'recovered', label: plugin.name, pluginId: plugin.pluginId, component: {} });
        try {
            await vi.advanceTimersByTimeAsync(10_000);
            expect(wrapper.get('button').text()).toBe('Open');
        } finally { pane.dispose(); }
    } finally {
        wrapper.unmount();
        vi.useRealTimers();
    }
});

it('offers Open only while this plugin has a registered pane', async () => {
    const { registerPaneApp } = usePaneApps();
    const unrelated = registerPaneApp({ id: 'other', label: 'Other', pluginId: 'other', component: {} });
    const wrapper = render({ ...plugin, action: 'open' });
    expect(wrapper.find('button').exists()).toBe(false);
    expect(wrapper.text()).toContain('Enabled in this workspace.');
    const pane = registerPaneApp({ id: 'tasks', label: plugin.name, pluginId: plugin.pluginId, component: {} });
    await nextTick();
    expect(wrapper.get('button').text()).toBe('Open');
    await wrapper.get('button').trigger('click');
    await flushPromises();
    expect(openInstalledPluginPane).toHaveBeenCalledWith(plugin.pluginId);
    pane.dispose();
    await nextTick();
    expect(wrapper.find('button').exists()).toBe(false);
    unrelated.dispose();
    wrapper.unmount();
});

it('refreshes instead of requesting repeat approval and lets a disabled owner enable the installed release', async () => {
    const api = vi.fn().mockResolvedValue({ setup: 'enabled', plugin: { ...plugin, action: 'open' } });
    vi.stubGlobal('$fetch', api);
    const wrapper = render(plugin);
    expect(wrapper.text()).not.toMatch(/approve|Marketplace/i);
    await wrapper.get('button').trigger('click');
    expect(wrapper.emitted('refresh')).toHaveLength(1);
    expect(api).not.toHaveBeenCalled();
    await wrapper.setProps({ plugin: { ...plugin, version: '0.4.0', action: 'turn-on' } });
    expect(wrapper.get('button').text()).toBe('Enable');
    await wrapper.get('button').trigger('click');
    await flushPromises();
    expect(api.mock.calls.map(([url]) => url)).toEqual(['/api/shop/plugins/or3-chat.tasks/enable']);
    expect(wrapper.emitted('updated')?.[0]?.[0]).toMatchObject({ action: 'open' });
    wrapper.unmount();
});
it('gets and enables the site version through Chat alone', async () => {
    const api = vi.fn().mockResolvedValueOnce({ canManage: true }).mockResolvedValueOnce({ setup: 'enabled', plugin: { ...plugin, action: 'open' } });
    vi.stubGlobal('$fetch', api);
    const wrapper = render({ ...plugin, version: '0.4.0', action: 'get-free' });
    await wrapper.get('button').trigger('click');
    await flushPromises();
    expect(api.mock.calls.map(([url]) => url)).toEqual(['/api/shop/plugins/or3-chat.tasks/get', '/api/shop/plugins/or3-chat.tasks/enable']);
    wrapper.unmount();
});
