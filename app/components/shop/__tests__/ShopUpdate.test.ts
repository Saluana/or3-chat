import { afterEach, expect, it, vi } from 'vitest';
import { flushPromises, mount } from '@vue/test-utils';
import ShopActionButton from '../ShopActionButton.vue';
import type { ShopPlugin } from '~~/shared/shop/view';

vi.mock('~/components/plugins/PluginSetupPage.vue', () => ({ default: { template: '<div />' } }));
vi.mock('~/components/ui/AppModal.vue', () => ({ default: { template: '<div />' } }));
vi.mock('~/composables/core/usePaneApps', () => ({ usePaneApps: () => ({ listPaneApps: { value: [] } }) }));
vi.mock('~/composables/auth/useSessionContext', () => ({ useSessionContext: () => ({
    data: { value: { session: { user: { id: 'user' }, workspace: { id: 'workspace' } } } },
}) }));
vi.mock('~/composables/shop/useShopNavigation', () => ({
    useShopChanges: () => ({ emit: vi.fn() }),
    useShopSessionVersion: () => ({ value: 0 }),
    useShopMutationVersion: () => ({ value: 0 }),
}));
vi.mock('~/composables/plugins/workspace-plugin-coordinator', () => ({ requestWorkspacePluginReconcile: vi.fn() }));
vi.mock('~/composables/plugins/portable-client-runtime', () => ({ getPortableClientSource: vi.fn() }));
vi.mock('~/composables/plugins/portable-pane', () => ({ openInstalledPluginPane: vi.fn() }));

afterEach(() => vi.unstubAllGlobals());
const plugin = { pluginId: 'or3-chat.tasks', name: 'OR3 Tasks', action: 'update-pending',
    canManage: true, terms: { kind: 'free' }, offerRevision: 2 } as ShopPlugin;
function render(item: ShopPlugin) {
    return mount(ShopActionButton, { props: { plugin: item }, global: { stubs: {
        UButton: { template: '<button><slot /></button>' },
    } } });
}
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
