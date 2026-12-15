import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { enableAutoUnmount, flushPromises, mount } from '@vue/test-utils';
import { defineComponent, nextTick, ref, shallowRef } from 'vue';
import { DASHBOARD_SUBPAGE_KEY, type DashboardSubpage } from '~/core/dashboard/dashboard-navigation-types';
import { createCoreDashboardItems } from '~/core/dashboard/core-items';
import AccountPage from '../AccountPage.vue';

const subpage = shallowRef<DashboardSubpage | null>(null);
const fetcher = vi.fn();
const openPage = vi.fn();
const notify = vi.fn();
const visible = ref<string[]>([]);
const pages = ref<string[]>([]);
const profile = ref({ authenticated: true, user: { id: 'alice', displayName: 'Alice Jones', email: 'alice@example.test' } });
const pending = ref(false);
const offline = ref(false);
vi.mock('nuxt/app', () => ({ useRuntimeConfig: () => ({ public: { ssrAuthEnabled: true } }) }));
vi.mock('~/composables/useIcon', () => ({ useIcon: (token: string) => ref(token) }));
vi.mock('~/composables/auth/useSessionContext', () => ({
    useSessionContext: () => ({ data: { value: { session: profile.value, offlineWorkspaceAccess: true } }, pending, error: ref(null) }),
}));
vi.mock('~/composables/auth/offline-workspace', () => ({ useOfflineWorkspace: () => offline }));
vi.mock('~/composables/workspace/useWorkspaceManagerSession', () => ({
    useWorkspaceManagerSession: () => ({ notifyOtherTabsAuthSessionChanged: notify }),
}));
vi.mock('~/composables/dashboard/useDashboardPlugins', () => ({
    useDashboardNavigation: () => ({ dashboardItems: ref([]), openPage }),
    listDashboardPluginPages: (id: string) => pages.value.filter(page => page.startsWith(id + '/'))
        .map(page => ({ id: page.split('/')[1] })),
}));
vi.mock('~/core/workspace-profiles', () => ({ projectProfileItems: () => visible.value.map(id => ({ id })) }));
vi.mock('../AccountDeletion.vue', () => ({ default: { template: '<div />' } }));
const flow = defineComponent({
    props: ['accountId', 'notifySignedOut', 'disabled', 'openBackup'], emits: ['step', 'cancel'],
    setup(_, { expose, emit }) {
        const confirming = ref(false);
        function advance(value: boolean) {
            confirming.value = value;
            emit('step', value ? 'confirm' : 'review');
        }
        expose({ back: () => confirming.value ? advance(false) : emit('cancel') });
        return { advance };
    },
    template: '<button id="continue" @click="advance(true)">{{ accountId }}</button>',
});

enableAutoUnmount(afterEach);
beforeEach(() => {
    subpage.value = null;
    pending.value = offline.value = false;
    profile.value.authenticated = true;
    profile.value.user.id = 'alice';
    visible.value = ['workspaces', 'hosted-billing'];
    pages.value = ['workspaces/backup', 'hosted-billing/plan'];
    openPage.mockReset();
    vi.stubGlobal('$fetch', fetcher.mockReset().mockResolvedValue({ enabled: true }));
});
afterEach(() => { vi.unstubAllGlobals(); });

async function renderPage() {
    const wrapper = mount(AccountPage, { attachTo: document.body, global: {
        provide: { [DASHBOARD_SUBPAGE_KEY as symbol]: subpage },
        stubs: { AccountDeletion: flow, AppIcon: true },
    } });
    await flushPromises();
    return wrapper;
}
const remove = '#dashboard-account-delete-row';
describe('Account in Settings', () => {
    it('leads authenticated Settings only, retaining Appearance first in local profiles', () => {
        expect(createCoreDashboardItems(true)[0]?.pages?.[0]).toMatchObject({
            id: 'account-settings', title: 'Account', access: { authRequired: true },
        });
        const local = createCoreDashboardItems(false)[0]?.pages;
        expect(local?.[0]?.id).toBe('theme-settings');
        expect(local?.some(page => page.id === 'account-settings')).toBe(false);
    });

    it('shows the signed-in identity and links only to visible, registered destinations', async () => {
        const page = await renderPage();
        expect(page.text()).toContain('Alice Jones');
        expect(page.text()).toContain('alice@example.test');
        expect(page.get('.account-avatar').text()).toBe('AJ');
        expect(fetcher).toHaveBeenCalledExactlyOnceWith('/api/account/deletion/availability', expect.anything());
        await page.get('#dashboard-account-backup-row').trigger('click');
        await page.get('#dashboard-account-billing-row').trigger('click');
        expect(openPage.mock.calls).toEqual([['workspaces', 'backup'], ['hosted-billing', 'plan']]);
        visible.value = ['workspaces'];
        pages.value = ['hosted-billing/plan'];
        await nextTick();
        expect(page.findAll('button')).toHaveLength(1);
    });

    it.each([null, { enabled: 'true' }, { enabled: false }])('hides the action unless explicitly available (%j)', async result => {
        fetcher.mockResolvedValueOnce(result);
        const page = await renderPage();
        expect(page.find(remove).exists()).toBe(false);
        expect(page.find('#dashboard-account-backup-row').exists()).toBe(true);
    });

    it('uses two native back steps, restoring focus and the cross-tab notifier', async () => {
        const page = await renderPage();
        await page.get(remove).trigger('click');
        expect(page.getComponent(flow).props('notifySignedOut')).toBe(notify);
        const openBackup = page.getComponent(flow).props('openBackup');
        if (typeof openBackup !== 'function') throw new Error('Missing backup action');
        openBackup();
        expect(openPage).toHaveBeenCalledWith('workspaces', 'backup');
        expect(subpage.value).toMatchObject({ title: 'Delete account', backOnEscape: true });
        await page.get('#continue').trigger('click');
        expect(subpage.value).toMatchObject({ title: 'Confirm deletion', backLabel: 'Delete account' });
        subpage.value!.back();
        expect(subpage.value?.title).toBe('Delete account');
        subpage.value!.back();
        await flushPromises();
        expect(subpage.value).toBeNull();
        expect(document.activeElement).toBe(page.get(remove).element);
    });

    it('drops a stale account challenge, gates offline transitions, and ignores late availability', async () => {
        const page = await renderPage();
        offline.value = true;
        await nextTick();
        expect(page.get(remove).attributes('disabled')).toBeDefined();
        offline.value = false;
        await nextTick();
        await page.get(remove).trigger('click');
        const late = Promise.withResolvers<{ enabled: boolean }>();
        fetcher.mockReturnValueOnce(late.promise).mockResolvedValueOnce({ enabled: false });
        profile.value.user.id = 'bob';
        await nextTick();
        expect(subpage.value).toBeNull();
        expect(page.find('#continue').exists()).toBe(false);
        profile.value.user.id = 'carol';
        late.resolve({ enabled: true });
        await flushPromises();
        expect(page.find(remove).exists()).toBe(false);
        profile.value.authenticated = false;
        await nextTick();
        expect(page.text()).not.toContain('alice@example.test');
        expect(page.findAll('button')).toHaveLength(0);
    });
});
