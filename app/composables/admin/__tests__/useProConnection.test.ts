import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { flushPromises, mount } from '@vue/test-utils';
import ProConnection from '~/components/admin/shop/ProConnection.vue';

const mocks = vi.hoisted(() => ({ request: vi.fn(), confirm: vi.fn() }));
vi.mock('ofetch', () => ({ $fetch: mocks.request }));
vi.mock('../useConfirmDialog', () => ({
    useConfirmDialog: () => ({ confirm: mocks.confirm }),
}));
vi.mock('../useAdminExtensions', () => ({
    ADMIN_HEADERS: { 'x-or3-admin-intent': 'admin' },
}));
vi.mock('~/composables/useThemeResolver', () => ({
    useThemeOverrides: () => ({}),
}));

const base = {
    state: 'disconnected',
    revision: 'old',
    marketplaceUrl: 'https://market.example/pro',
    link: null,
    pairing: null,
};
const pending = {
    ...base,
    state: 'pairing',
    revision: 'new',
    pairing: {
        code: 'ABCD-2345',
        label: 'Team',
        role: 'staging',
        verificationUrl: 'https://market.example/pro/connect',
        expiresAt: '2030-01-01T00:10:00.000Z',
        retryAfterMs: 5000,
    },
};
function panel() {
    return mount(ProConnection, {
        global: {
            directives: { theme: () => {} },
            stubs: {
                ProVersions: true,
                UFormField: { template: '<div><slot/></div>' },
                UInput: {
                    template: '<input @input="$emit(\'update:modelValue\', $event.target.value)" />',
                },
                USelect: {
                    template:
                        '<select @change="$emit(\'update:modelValue\', $event.target.value)"><option>staging</option></select>',
                },
                UButton: { template: '<button><slot/></button>' },
                ULink: { template: '<a><slot/></a>' },
            },
        },
    });
}
beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    vi.setSystemTime(new Date('2030-01-01T00:00:00.000Z'));
    mocks.request.mockReset();
    mocks.confirm.mockReset();
});
afterEach(() => vi.useRealTimers());
describe('Admin Shop Pro panel', () => {
    it('starts a staging pairing, polls with the revision only, stops on unmount', async () => {
        mocks.request.mockResolvedValueOnce(base).mockResolvedValue(pending);
        const wrapper = panel();
        await flushPromises();
        await wrapper.get('input').setValue(' Team ');
        await wrapper.get('select').setValue('staging');
        await wrapper.get('form').trigger('submit');
        await flushPromises();
        expect(mocks.request).toHaveBeenLastCalledWith(
            '/api/admin/pro/connect',
            expect.objectContaining({
                method: 'POST',
                headers: { 'x-or3-admin-intent': 'admin' },
                body: {
                    revision: 'old',
                    role: 'staging',
                    label: 'Team',
                    replace: false,
                },
            })
        );
        expect(wrapper.text()).toContain('ABCD-2345');
        expect(wrapper.get('[target="_blank"]').attributes('to')).toBe(pending.pairing.verificationUrl);
        await vi.advanceTimersByTimeAsync(5000);
        expect(mocks.request).toHaveBeenLastCalledWith(
            '/api/admin/pro/poll',
            expect.objectContaining({ body: { revision: 'new' } })
        );
        wrapper.unmount();
        await vi.advanceTimersByTimeAsync(30_000);
        expect(mocks.request).toHaveBeenCalledTimes(3);
    });
    it('separates ended support from ownership and requires replacement confirmation', async () => {
        mocks.request.mockResolvedValue({
            ...base,
            state: 'linked',
            link: {
                siteId: 'site_abc',
                role: 'production',
                label: 'Team',
                linkExpiresAt: '2030-01-03T00:00:00.000Z',
            },
            purchase: {
                state: 'owned',
                support: 'ended',
                includedBefore: '2029-01-01T00:00:00.000Z',
            },
        });
        mocks.confirm.mockResolvedValue(false);
        const wrapper = panel();
        await flushPromises();
        expect(wrapper.text()).toContain('priority support ended');
        expect(wrapper.get('[target="_blank"]').attributes('to')).toBe(
            base.marketplaceUrl + '?site=site_abc'
        );
        expect(wrapper.get('form').element.closest('details')?.open).toBe(false);
        expect(wrapper.text()).toContain('2029-01-01 00:00:00 UTC');
        expect(wrapper.text()).toContain('You keep eligible');
        expect(wrapper.text()).toContain('pairing again soon');
        await wrapper.get('input').setValue('Team');
        await wrapper.get('form').trigger('submit');
        expect(mocks.confirm).toHaveBeenCalledOnce();
        expect(mocks.request).toHaveBeenCalledOnce();
        wrapper.unmount();
    });
    it.each([14, 15])('warns only within 14 days of the cutoff (%i days)', async (days) => {
        mocks.request.mockResolvedValue({
            ...base,
            state: 'linked',
            link: {
                siteId: 'site_123',
                label: 'Team',
                role: 'staging',
                linkExpiresAt: '2031-01-01T00:00:00Z',
            },
            purchase: {
                state: 'owned',
                support: 'current',
                includedBefore: new Date(Date.now() + days * 86400000).toISOString(),
            },
        });
        const wrapper = panel();
        await flushPromises();
        expect(wrapper.text().includes('end soon')).toBe(days === 14);
        expect(wrapper.text()).not.toContain('pairing again soon');
        expect(wrapper.get('h2').text()).toBe('Team');
        wrapper.unmount();
    });
    it('shows setup instructions on an unsupported host and suppresses upstream error details', async () => {
        mocks.request.mockRejectedValueOnce({ status: 404 }).mockRejectedValueOnce(Error('sensitive'));
        const wrapper = panel();
        await flushPromises();
        expect(wrapper.text()).toContain('persistent admin storage');
        expect(wrapper.find('form').exists()).toBe(false);
        await wrapper.get('button').trigger('click');
        await flushPromises();
        expect(wrapper.get('[role="alert"]').text()).not.toContain('sensitive');
        wrapper.unmount();
    });
});
