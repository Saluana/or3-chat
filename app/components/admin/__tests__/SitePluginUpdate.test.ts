import { afterEach, expect, it, vi } from 'vitest';
import { flushPromises, mount } from '@vue/test-utils';
import SitePluginUpdate from '../SitePluginUpdate.vue';
import type { AdminShopPlugin } from '~~/server/api/admin/shop/offers/index.get';
import type { MarketplaceUpdateCheckPlugin } from '~/composables/marketplace/useMarketplace';

const { start } = vi.hoisted(() => ({ start: vi.fn() }));
vi.mock('~/composables/admin/useAdminExtensions', () => ({ ADMIN_HEADERS: { 'x-or3-admin-intent': 'admin' } }));
vi.mock('~/components/admin/WorkspaceSelector.vue', () => ({ default: { template: '<div />' } }));
vi.mock('~/composables/marketplace/useMarketplace', () => ({
    useMarketplaceInstall: () => ({ listOperations: async () => [], start, error: { value: null } }),
}));
const pluginId = 'or3-chat.tasks';
const release = { version: '0.4.0', packageTreeSha256: 'new', releaseId: 'id', authoritySha256: 'hash' };
const offer = { revision: 1, listed: true, approved: true, featured: false, terms: { kind: 'free' },
    reviewedLicense: { textSha256: 'license', expression: 'MIT' } };
const listing = { pluginId, name: 'OR3 Tasks', offer } as unknown as AdminShopPlugin;
async function render(approved = true, stale = false, changedLicense = false, count = 1) {
    const entry = { pluginId, installedVersion: '0.3.2',
        updateScope: { workspaceId: 'w', count, free: true, fingerprint: 'set' },
        ...(approved ? { status: 'update-available', latestVersion: '0.4.0', release }
            : { status: 'site-review', reviewVersion: '0.4.0', latestVersion: null }),
    } as MarketplaceUpdateCheckPlugin;
    const api = vi.fn().mockResolvedValueOnce({
        pluginId, ...release, requestedGrants: ['tools.register.client'], authority: { trust: 'isolated-client' },
        current: { revision: 4, catalogVisible: true, approvedRelease: approved ? { ...release, releaseId: stale ? 'other' : 'id' } : { version: '0.3.2' } },
    });
    if (!approved) api.mockResolvedValueOnce({});
    const installed = { ...listing, release: { ...release, license: changedLicense ? { expression: 'different' } : offer.reviewedLicense } };
    api.mockResolvedValueOnce({}).mockResolvedValueOnce({ plugins: [{ ...installed, offer: { ...offer, review: 'permissions' } }] })
        .mockResolvedValueOnce({}).mockResolvedValueOnce({ plugins: [installed] });
    vi.stubGlobal('$fetch', api);
    start.mockResolvedValue({ pluginId, workspaceId: 'w', version: '0.4.0', release, status: 'completed', installOnly: true });
    const wrapper = mount(SitePluginUpdate, {
        props: { entry, listing },
        global: { stubs: { SiteReleaseReview: true, UButton: { template: '<button><slot /></button>' } } },
    });
    await flushPromises();
    return { api, wrapper };
}
afterEach(() => { vi.unstubAllGlobals(); vi.clearAllMocks(); });

it.each([true, false])('installs once and verifies Shop, already approved = %s', async approved => {
    const { api, wrapper } = await render(approved);
    expect(api).toHaveBeenCalledTimes(1);
    const button = wrapper.get('button');
    expect(button.text()).toBe('Update to 0.4.0');
    await Promise.all([button.trigger('click'), button.trigger('click')]);
    await flushPromises();
    expect(start).toHaveBeenCalledTimes(1);
    expect(start).toHaveBeenCalledWith(expect.objectContaining({ installOnly: true, workspaceId: 'w',
        expectedRelease: { releaseId: 'id', packageTreeSha256: 'new' } }));
    const posts = api.mock.calls.filter(([, options]) => options?.method === 'POST');
    expect(posts.map(([url]) => url)).toEqual([...(approved ? [] : ['/api/admin/plugins/site-catalog']),
        '/api/admin/plugins/packages/or3-chat.tasks/grants', '/api/admin/shop/offers']);
    expect(posts.at(-1)?.[1].body).toMatchObject({ action: 'list', terms: offer.terms, featured: false, expectedRevision: 1 });
    expect(wrapper.text()).toContain('Shop listing is up to date');
    expect(wrapper.find('button').exists()).toBe(false);
});
it('stops before writing when the approved identity changes', async () => {
    const { wrapper, api } = await render(true, true);
    expect(wrapper.text()).toContain('changed');
    expect(wrapper.find('button').exists()).toBe(false);
    expect(api).toHaveBeenCalledTimes(1);
});
it('does not confirm a changed Shop license', async () => {
    const { wrapper, api } = await render(true, false, true);
    await wrapper.get('button').trigger('click');
    await flushPromises();
    expect(wrapper.text()).toContain('confirm the license');
    expect(api.mock.calls.filter(([, options]) => options?.method === 'POST')).toHaveLength(1);
});

it('uses the previous test workspace without asking or enabling it when no workspaces are active', async () => {
    const { wrapper, api } = await render(true, false, false, 0);
    expect(wrapper.findAll('button').map(button => button.text())).toEqual(['Update to 0.4.0']);
    await wrapper.get('button').trigger('click');
    await flushPromises();
    expect(start).toHaveBeenCalledWith(expect.objectContaining({ workspaceId: 'w', installOnly: true }));
    expect(api.mock.calls.some(([url]) => url.includes('workspace-enable'))).toBe(false);
    expect(wrapper.text()).toContain('Shop listing is up to date');
});
it('leaves the Shop listing untouched if installation fails', async () => {
    const { wrapper, api } = await render(false);
    start.mockRejectedValueOnce(new Error('Test failed'));
    await wrapper.get('button').trigger('click');
    await flushPromises();
    expect(wrapper.get('[role="alert"]').text()).toContain('Test failed');
    expect(api.mock.calls.some(([url]) => url.includes('shop/offers'))).toBe(false);
    expect(wrapper.emitted('busy')).toEqual([[true], [false]]);
});
