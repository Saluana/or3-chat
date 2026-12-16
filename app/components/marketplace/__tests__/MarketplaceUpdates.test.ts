import { flushPromises, mount } from '@vue/test-utils';
import { expect, it, vi } from 'vitest';
import MarketplaceUpdates from '../MarketplaceUpdates.vue';

const start = vi.hoisted(() => vi.fn());
const release = { releaseId: 'approved-release', packageTreeSha256: 'sha256-' + 'a'.repeat(64) };
const entry = { pluginId: 'chat.tasks', installedVersion: '1.0', latestVersion: '1.1', status: 'update-available',
    release: { ...release, version: '1.1', requestedGrants: [], approvalRequired: false } };
vi.mock('#imports', () => ({ useRoute: () => ({ query: {} }), useRouter: vi.fn(), useToast: () => ({ add: vi.fn() }) }));
vi.mock('~/composables/marketplace/useMarketplace', async load => ({
    ...await load<Record<string, unknown>>(),
    useMarketplaceInstalled: () => ({
        workspaceId: { value: 'current' }, packages: { value: [entry] }, load: async () => {},
        loading: { value: false }, error: { value: null }, canManageSitePlugins: { value: true },
    }),
    useMarketplaceUpdateCheck: () => ({
        result: { value: { ok: true, configured: true, plugins: [entry] } },
        check: vi.fn(), loading: { value: false }, error: { value: null },
    }),
    useMarketplaceInstall: () => ({ start, status: { value: null } }),
    useMarketplaceConsent: vi.fn(),
}));

it('stages the exact site-approved update without enabling the review workspace', async () => {
    const wrapper = mount(MarketplaceUpdates, { global: { stubs: {
        UButton: { template: '<button><slot /></button>' }, NuxtLink: true,
    } } });
    await flushPromises();
    await wrapper.get('[data-testid="marketplace-update-review"]').trigger('click');
    await flushPromises();
    expect(start).toHaveBeenCalledWith({
        pluginId: entry.pluginId, version: '1.1', workspaceId: 'current', expectedWorkspaceId: 'current',
        installOnly: true, expectedRelease: release,
    });
    wrapper.unmount();
});
