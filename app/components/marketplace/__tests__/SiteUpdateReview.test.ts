import { afterEach, expect, it, vi } from 'vitest';
import { flushPromises, mount } from '@vue/test-utils';
import SiteUpdateReview from '../SiteUpdateReview.vue';

vi.mock('~/composables/admin/useAdminExtensions', () => ({ ADMIN_HEADERS: { 'x-or3-admin-intent': 'admin' } }));

const entry = {
    pluginId: 'or3-chat.tasks', installedVersion: '0.3.2', latestVersion: null,
    status: 'site-review' as const, reviewVersion: '0.4.0',
};
const preview = {
    pluginId: entry.pluginId, version: '0.4.0', releaseId: 'release', packageTreeSha256: 'tree',
    authoritySha256: 'authority', requestedGrants: [], authority: null,
    current: { revision: 3, catalogVisible: true, approvedRelease: { version: '0.3.2' } },
};
function render() {
    return mount(SiteUpdateReview, {
        props: { entry, name: 'OR3 Tasks' },
        global: { stubs: { SiteReleaseReview: true, UButton: { template: '<button><slot /></button>' } } },
    });
}
afterEach(() => vi.unstubAllGlobals());

it('only approves the exact verified release after a second explicit click', async () => {
    const api = vi.fn().mockResolvedValueOnce(preview).mockResolvedValueOnce({});
    vi.stubGlobal('$fetch', api);
    const wrapper = render();
    expect(wrapper.text()).toContain('OR3 Tasks');
    expect(api).not.toHaveBeenCalled();
    await wrapper.get('button').trigger('click');
    await flushPromises();
    expect(api).toHaveBeenCalledTimes(1);
    expect(wrapper.get('button').text()).toBe('Approve for site');
    await wrapper.get('button').trigger('click');
    await flushPromises();
    expect(api).toHaveBeenLastCalledWith('/api/admin/plugins/site-catalog', expect.objectContaining({
        method: 'POST', body: { action: 'approve', pluginId: entry.pluginId, version: '0.4.0', expectedRevision: 3,
            expectedReleaseId: 'release', expectedPackageTreeSha256: 'tree', expectedAuthoritySha256: 'authority' },
    }));
    expect(wrapper.emitted('approved')).toHaveLength(1);
});

it('refuses an outdated preview', async () => {
    vi.stubGlobal('$fetch', vi.fn().mockResolvedValue({ ...preview, version: '0.5.0' }));
    const wrapper = render();
    await wrapper.get('button').trigger('click');
    await flushPromises();
    expect(wrapper.find('[role="alert"]').exists()).toBe(true);
    expect(wrapper.text()).not.toContain('Approve for site');
});
