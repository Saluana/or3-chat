import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { enableAutoUnmount, flushPromises, mount } from '@vue/test-utils';
import { defineComponent, h, onUnmounted, ref } from 'vue';
import AccountDeletion from '../AccountDeletion.vue';
import AccountDeletionReceipt from '../AccountDeletionReceipt.vue';
import { recoverAccountReceipt } from '~/utils/account-deletion-receipt';

const cleanup = vi.fn();
const openBackup = vi.fn();
const notifySignedOut = vi.fn();
const clear = vi.fn();
const invalidate = vi.fn();
const fetcher = vi.fn();
const cachedReceipt = ref<unknown>(null);
const auth = ref({ session: { user: { id: 'a', email: 'test@example.org' }, authenticated: true } });
const app = { runWithContext: (run: () => unknown) => run() };
vi.mock('nuxt/app', () => ({ useState: () => cachedReceipt, useNuxtApp: () => app }));
vi.mock('~/composables/auth/useSessionContext', () => ({
    useSessionContext: () => ({ data: auth }),
    clearClientWorkspaceSession: () => clear(),
}));
vi.mock('~/composables/auth/offline-workspace', () => ({
    useOfflineWorkspace: () => ({ value: null }),
    invalidateOfflineWorkspace: () => invalidate(),
}));
vi.mock('~/utils/logout-cleanup', () => ({ cleanupConfirmedLogout: (...args: unknown[]) => cleanup(...args) }));
const review = () => ({
    providerId: 'basic-auth', expiresAt: Date.now() + 300_000, confirmation: 'secret',
    personalCount: 2, sharedCount: 3, membershipCount: 4, billingEnabled: true,
});
const accepted = { status: 'accepted', receipt: '00000000-0000-4000-8000-000000000001', sharedReview: true, acceptedAt: Date.now() };
const stubs = {
    AppIcon: true,
    UButton: { template: '<button><slot/></button>' },
    UInput: { props: ['modelValue'], emits: ['update:modelValue'], template: '<input :value="modelValue" @input="$emit(\'update:modelValue\', $event.target.value)" />' },
    UFormField: { template: '<label><slot name="label"/><slot/></label>' },
};
enableAutoUnmount(afterEach);
beforeEach(() => {
    auth.value.session.user.id = 'a';
    cachedReceipt.value = null;
    openBackup.mockReset();
    notifySignedOut.mockReset();
    cleanup.mockReset().mockResolvedValue(undefined);
    clear.mockReset();
    invalidate.mockReset();
    vi.stubGlobal('$fetch', fetcher.mockReset());
});
afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    sessionStorage.clear();
});
async function open(disabled = false) {
    const wrapper = mount(AccountDeletion, { props: { accountId: 'a', disabled, notifySignedOut, openBackup }, global: { stubs } });
    await flushPromises();
    return wrapper;
}
async function showReview(providerId = 'basic-auth') {
    fetcher.mockResolvedValueOnce({ ...review(), providerId });
    return open();
}
async function confirmStep(providerId = 'clerk') {
    const wrapper = await showReview(providerId);
    await wrapper.get('.deletion-actions button:last-child').trigger('click');
    return wrapper;
}

describe('deletion from Account settings', () => {
    it('issues no preview when disabled', async () => {
        const wrapper = await open(true);
        expect(wrapper.find('form').exists()).toBe(false);
        expect(fetcher).not.toHaveBeenCalled();
    });

    it('requires an explicit Continue and keeps navigation reversible without retaining credentials', async () => {
        const wrapper = await showReview();
        expect(wrapper.text()).toContain('test@example.org');
        await wrapper.get('p button').trigger('click');
        expect(openBackup).toHaveBeenCalledOnce();
        await wrapper.setProps({ openBackup: undefined });
        expect(wrapper.text()).toContain('Save a copy');
        expect(wrapper.find('form').exists()).toBe(false);
        expect(wrapper.emitted('step')).toEqual([['review']]);
        expect(fetcher).toHaveBeenCalledWith('/api/account/deletion/preview', expect.objectContaining({
            method: 'POST', body: {}, retry: 0, headers: { 'x-or3-cloud-intent': 'mutation', 'x-or3-account-id': 'a' },
        }));
        const proceed = () => wrapper.get('.deletion-actions button:last-child').trigger('click');
        await proceed();
        expect(wrapper.text()).toContain('test@example.org');
        expect(wrapper.text()).toContain('DELETE MY ACCOUNT');
        await wrapper.get('input[type=password]').setValue('not-retained');
        await wrapper.get('[aria-label="Confirmation phrase"]').setValue('DELETE MY ACCOUNT');
        wrapper.vm.back();
        await flushPromises();
        expect(wrapper.find('form').exists()).toBe(false);
        expect(wrapper.emitted('step')).toEqual([['review'], ['confirm'], ['review']]);
        await proceed();
        expect((wrapper.get('input[type=password]').element as HTMLInputElement).value).toBe('');
        expect((wrapper.get('[aria-label="Confirmation phrase"]').element as HTMLInputElement).value).toBe('');
        await wrapper.get('.deletion-actions button:first-child').trigger('click');
        expect(wrapper.emitted('cancel')).toHaveLength(1);
        expect(fetcher).toHaveBeenCalledTimes(1);
    });

    it('omits irrelevant counts, handles singular nouns and expires a pending confirmation', async () => {
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
        fetcher.mockResolvedValueOnce({ ...review(), personalCount: 1, sharedCount: 0, membershipCount: 0, billingEnabled: false });
        const wrapper = await open();
        expect(wrapper.text()).toContain('1 personal workspace will be deleted');
        expect(wrapper.text()).not.toMatch(/shared workspace|your plan won’t renew/);
        await wrapper.get('.deletion-actions button:last-child').trigger('click');
        await vi.advanceTimersByTimeAsync(300_001);
        expect(wrapper.get('[role=alert]').text()).toContain('expired');
        expect(wrapper.find('form').exists()).toBe(false);
        wrapper.vm.back();
        expect(wrapper.emitted('cancel')).toHaveLength(1);
        expect(fetcher).toHaveBeenCalledTimes(1);
    });

    it.each(['basic-auth', 'supabase'])('previews %s impact, requires an exact phrase and current password, submits only once and preserves a sanitized receipt after signout', async providerId => {
        const wrapper = await showReview(providerId);
        expect(wrapper.text()).toMatch(/2 personal workspaces.*Trash.*4 shared workspaces.*3 shared workspaces/);
        expect(wrapper.text()).toContain('existing co-owner');
        expect(wrapper.text()).toContain('your plan won’t renew');
        expect(wrapper.text()).toContain('unsynced edits');
        await wrapper.get('.deletion-actions button:last-child').trigger('click');
        const form = wrapper.get('form');
        await form.trigger('submit');
        await wrapper.get('[aria-label="Confirmation phrase"]').setValue('DELETE MY ACCOUNT');
        await form.trigger('submit');
        await wrapper.get('[aria-label="Current password"]').setValue('verified password');
        expect(fetcher).toHaveBeenCalledTimes(1);
        let finish!: (v: unknown) => void;
        fetcher.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
        await form.trigger('submit');
        await form.trigger('submit');
        expect(fetcher).toHaveBeenCalledTimes(2);
        expect(fetcher).toHaveBeenLastCalledWith('/api/account/deletion/confirm', expect.objectContaining({
            body: { phrase: 'DELETE MY ACCOUNT', confirmation: 'secret', reauth: 'verified password' },
            headers: { 'x-or3-cloud-intent': 'mutation', 'x-or3-account-id': 'a' },
            retry: 0, method: 'POST',
        }));
        expect(cleanup).not.toHaveBeenCalled();
        finish({ ...accepted, opaque: 'unexpected provider data' });
        await flushPromises();
        expect(cleanup).toHaveBeenCalledWith({ session: null, appAccessAllowed: false }, app, 'a');
        expect(clear).toHaveBeenCalledOnce();
        expect(invalidate).toHaveBeenCalledOnce();
        expect(notifySignedOut).toHaveBeenCalledOnce();
        expect(cachedReceipt.value).toEqual(accepted);
        expect(recoverAccountReceipt()).toEqual(accepted);
        expect(JSON.stringify(sessionStorage)).not.toMatch(/secret|password|unexpected/);
        const result = mount(AccountDeletionReceipt, { global: { stubs } });
        expect(result.get('#account-deletion-receipt').text()).toBe(accepted.receipt);
        const save = result.get('a[download="or3-deletion-receipt.txt"]');
        expect(decodeURIComponent(save.attributes('href') ?? '')).toContain(accepted.receipt);
        expect(result.text()).toContain('ownership review');
        expect(result.text()).toContain('still being processed');
    });

    it('disposes signed-in workspace subscriptions before detaching the database', async () => {
        const order: string[] = [];
        const shell = defineComponent(() => {
            onUnmounted(() => { order.push('unmounted'); });
            return () => h(AccountDeletion, { accountId: 'a', disabled: false, notifySignedOut });
        });
        fetcher.mockResolvedValueOnce({ ...review(), providerId: 'clerk' })
            .mockResolvedValueOnce(accepted);
        clear.mockImplementationOnce(() => { order.push('session-cleared'); });
        const parent = mount(defineComponent(() => () => cachedReceipt.value ? h('main') : h(shell)), { global: { stubs } });
        await flushPromises();
        await parent.get('.deletion-actions button:last-child').trigger('click');
        await flushPromises();
        await parent.get('[aria-label="Confirmation phrase"]').setValue('DELETE MY ACCOUNT');
        await parent.get('form').trigger('submit');
        await flushPromises();
        expect(order).toEqual(['unmounted', 'session-cleared']);
        expect(cleanup).toHaveBeenCalledOnce();
    });

    it.each([
        ['CONNECT_PROVISIONING', 'Wait for OR3 Connect'],
        ['OWNERSHIP_TRANSFER_REQUIRED', 'Transfer ownership'],
        ['BOOTSTRAP_ACCOUNT', 'bootstrap login'],
    ])('explains %s at preview and confirmation without logging out', async (code, message) => {
        const refusal = { data: { statusCode: 409, data: { code } } };
        fetcher.mockRejectedValueOnce(refusal);
        const wrapper = await open();
        expect(wrapper.get('[role=alert]').text()).toContain(message);
        fetcher.mockResolvedValueOnce({ ...review(), providerId: 'clerk', billingEnabled: false, sharedCount: 0 });
        await wrapper.get('.deletion-actions button:last-child').trigger('click');
        await flushPromises();
        expect(wrapper.text()).not.toContain('your plan won’t renew');
        await wrapper.get('.deletion-actions button:last-child').trigger('click');
        fetcher.mockRejectedValueOnce(refusal);
        await wrapper.get('[aria-label="Confirmation phrase"]').setValue('DELETE MY ACCOUNT');
        await wrapper.get('form').trigger('submit');
        await flushPromises();
        expect(wrapper.get('[role=alert]').text()).toContain(message);
        expect(wrapper.find('form').exists()).toBe(false);
        expect(cleanup).not.toHaveBeenCalled();
    });

    it('requires a new preview after a rejected attempt and never sends a password to Clerk', async () => {
        const wrapper = await confirmStep();
        expect(wrapper.find('input[type=password]').exists()).toBe(false);
        fetcher.mockRejectedValueOnce({ data: { data: { code: 'REAUTH_REQUIRED' } } });
        await wrapper.get('[aria-label="Confirmation phrase"]').setValue('DELETE MY ACCOUNT');
        await wrapper.get('form').trigger('submit');
        await flushPromises();
        expect(fetcher.mock.calls[1]?.[1].body).toEqual({ phrase: 'DELETE MY ACCOUNT', confirmation: 'secret' });
        expect(wrapper.find('form').exists()).toBe(false);
        expect(wrapper.get('[role=alert]').text()).toContain('Verify your identity');
        expect(cleanup).not.toHaveBeenCalled();
        expect(recoverAccountReceipt()).toBeNull();
    });

    it('preserves an accepted request when the dashboard closes while waiting', async () => {
        const wrapper = await confirmStep();
        let finish!: (v: unknown) => void;
        fetcher.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
        await wrapper.get('[aria-label="Confirmation phrase"]').setValue('DELETE MY ACCOUNT');
        await wrapper.get('form').trigger('submit');
        wrapper.unmount();
        finish(accepted);
        await flushPromises();
        expect(recoverAccountReceipt()).toEqual(accepted);
        expect(clear).toHaveBeenCalledOnce();
        expect(notifySignedOut).toHaveBeenCalledOnce();
    });

    it('never signs out a different account after an in-flight reply', async () => {
        const wrapper = await confirmStep();
        fetcher.mockImplementationOnce(async () => {
            auth.value.session.user.id = 'b';
            return accepted;
        });
        await wrapper.get('[aria-label="Confirmation phrase"]').setValue('DELETE MY ACCOUNT');
        await wrapper.get('form').trigger('submit');
        await flushPromises();
        expect(clear).not.toHaveBeenCalled();
        expect(cleanup).not.toHaveBeenCalled();
        expect(invalidate).not.toHaveBeenCalled();
        expect(recoverAccountReceipt()).toBeNull();
    });

    it('never accepts a malformed receipt or signs out prematurely', async () => {
        const wrapper = await confirmStep();
        fetcher.mockResolvedValueOnce({ ...accepted, receipt: 'invalid' });
        await wrapper.get('[aria-label="Confirmation phrase"]').setValue('DELETE MY ACCOUNT');
        await wrapper.get('form').trigger('submit');
        await flushPromises();
        expect(wrapper.get('[role=alert]').text()).toContain('could not be confirmed');
        expect(clear).not.toHaveBeenCalled();
        expect(recoverAccountReceipt()).toBeNull();
    });
});
