import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createApp, defineComponent, nextTick, ref } from 'vue';
import type { BillingStatus } from '../runtime/types';
import { useBilling } from '../runtime/composables/useBilling';

const fetch = vi.hoisted(() => vi.fn());
const account = (id: string) => ({ session: { user: { id } }, workspaceHome: { revision: 1 }, cloudAccess: { enabled: false, expiresAt: 0 } });
const session = ref(account('alice'));
const checking = ref(false);
const sessionError = ref<Error | null>(null);
const refreshSession = vi.fn(async () => {});
vi.mock('ofetch', () => ({ $fetch: fetch }));
vi.mock('~/composables/auth/useSessionContext', () => ({ useSessionContext: () => ({ data: session, pending: checking, error: sessionError, refresh: refreshSession }) }));

describe('billing account switching', () => {
    let unmount: (() => void) | undefined;
    beforeEach(() => { session.value = account('alice'); });
    afterEach(() => {
        vi.unstubAllGlobals();
        unmount?.();
        fetch.mockReset();
        refreshSession.mockReset();
        checking.value = false;
        sessionError.value = null;
        vi.useRealTimers();
    });

    function mountBilling(holdInitialStatus = true) {
        let billing!: ReturnType<typeof useBilling>;
        if (holdInitialStatus) fetch.mockReturnValueOnce(new Promise(() => {}));
        const app = createApp(defineComponent({ setup() { billing = useBilling(); return () => null; } }));
        app.mount(document.createElement('div'));
        unmount = () => app.unmount();
        const assign = vi.fn();
        vi.stubGlobal('window', { location: { assign }, removeEventListener: window.removeEventListener.bind(window) });
        return { billing, assign };
    }

    function commit(id: string) {
        session.value = account(id);
        checking.value = false;
    }

    it.each(['checkout', 'portal'] as const)('holds a late %s URL until the account is confirmed', async action => {
        const { billing, assign } = mountBilling();
        const url = 'https://billing.stripe.com/session';
        fetch.mockResolvedValueOnce({ url }).mockResolvedValueOnce({ userId: 'bob' }).mockResolvedValueOnce({ url });
        const first = billing.redirect(action);
        checking.value = true;
        await nextTick();
        expect(assign).not.toHaveBeenCalled();
        commit('bob');
        await first;
        expect(assign).not.toHaveBeenCalled();
        refreshSession.mockClear();
        const second = billing.redirect(action);
        checking.value = true;
        await nextTick();
        expect(assign).not.toHaveBeenCalled();
        commit('bob');
        await second;
        expect(assign).toHaveBeenCalledExactlyOnceWith(url);
        expect(billing.busy.value).toBe(false);
        expect(refreshSession).not.toHaveBeenCalled();
    });

    it.each([false, true])('leaves an in-flight auth check in charge (reconcile %s)', async reconcile => {
        const { billing } = mountBilling();
        fetch.mockResolvedValueOnce({ userId: 'alice', allowed: true, state: 'active', paidUntil: Date.now() + 5000 });
        const result = billing.refresh(reconcile);
        checking.value = true;
        await nextTick();
        expect(refreshSession).not.toHaveBeenCalled();
        expect(billing.status.value).toBeNull();
        commit('alice');
        await result;
        expect(billing.status.value?.userId).toBe('alice');
        expect(refreshSession).not.toHaveBeenCalled();
    });

    it.each(['checkout', 'portal', 'status', 'refresh'] as const)('rejects %s after a workspace home update and a veto', async action => {
        const { billing, assign } = mountBilling();
        fetch.mockResolvedValueOnce({ userId: 'alice', url: 'https://billing.stripe.com/session' });
        const redirect = action === 'checkout' || action === 'portal';
        const result = redirect ? billing.redirect(action) : billing.refresh(action === 'refresh');
        checking.value = true;
        await nextTick();
        // applyWorkspaceHome replaces the payload without committing a new session.
        session.value = { ...session.value, workspaceHome: { revision: 2 } };
        checking.value = false;
        await result;
        expect(assign).not.toHaveBeenCalled();
        expect(billing.status.value).toBeNull();
        expect(billing.error.value).toContain(redirect ? 'Could not open billing' : 'Could not check your subscription');
        expect(refreshSession).not.toHaveBeenCalled();
    });

    it.each(['checkout', 'portal', 'status', 'refresh'] as const)('allows a fresh %s after an earlier failed session check', async action => {
        const { billing, assign } = mountBilling();
        const url = 'https://billing.stripe.com/session';
        const late = Promise.withResolvers<{ url: string; userId: string }>();
        fetch.mockReturnValueOnce(late.promise).mockResolvedValueOnce({ userId: 'alice', url });
        const redirect = action === 'checkout' || action === 'portal';
        const request = () => redirect ? billing.redirect(action) : billing.refresh(action === 'refresh');
        const first = request();
        checking.value = true;
        sessionError.value = new Error('offline');
        checking.value = false;
        late.resolve({ url, userId: 'alice' });
        await first;
        expect(assign).not.toHaveBeenCalled();
        expect(billing.status.value).toBeNull();
        expect(billing.error.value).toContain('Could not');
        await request();
        expect(billing.error.value).toBe('');
        if (redirect) expect(assign).toHaveBeenCalledExactlyOnceWith(url);
        else expect(billing.status.value?.userId).toBe('alice');
        expect(fetch).toHaveBeenCalledTimes(3);
    });

    it('fails closed on a failed check and reports a second failed attempt without replay', async () => {
        const { billing, assign } = mountBilling();
        fetch.mockResolvedValueOnce({ url: 'https://billing.stripe.com/session' });
        const result = billing.redirect('portal');
        checking.value = true;
        await nextTick();
        sessionError.value = new Error('offline');
        checking.value = false;
        await result;
        expect(billing.error.value).toContain('Could not open billing');
        expect(billing.busy.value).toBe(false);
        sessionError.value = null;
        fetch.mockRejectedValueOnce(new Error('still offline'));
        await billing.redirect('portal');
        expect(billing.error.value).toContain('Could not open billing');
        expect(billing.busy.value).toBe(false);
        expect(assign).not.toHaveBeenCalled();
        expect(fetch).toHaveBeenCalledTimes(3);
    });

    it('discards a superseded read even when the same account returns', async () => {
        const { billing } = mountBilling();
        fetch.mockResolvedValueOnce({ userId: 'alice', state: 'expired' })
            .mockResolvedValueOnce({ userId: 'alice', state: 'trial' });
        const stale = billing.refresh();
        checking.value = true;
        await nextTick();
        const latest = billing.refresh();
        await nextTick();
        await stale;
        expect(billing.status.value).toBeNull();
        commit('alice');
        await latest;
        expect(billing.status.value?.state).toBe('trial');
        expect(refreshSession).not.toHaveBeenCalled();
    });

    it.each(['dispose', 'timeout', 'veto'])('releases the pending redirect on %s', async reason => {
        vi.useFakeTimers();
        const { billing, assign } = mountBilling();
        fetch.mockResolvedValueOnce({ url: 'https://billing.stripe.com/session' });
        const result = billing.redirect('portal');
        checking.value = true;
        await nextTick();
        if (reason === 'dispose') {
            unmount?.();
            unmount = undefined;
        } else if (reason === 'timeout') {
            await vi.advanceTimersByTimeAsync(10_000);
        } else {
            checking.value = false;
        }
        await result;
        commit('alice');
        await nextTick();
        expect(assign).not.toHaveBeenCalled();
        if (reason !== 'dispose') {
            expect(billing.busy.value).toBe(false);
            expect(billing.error.value).toContain('Could not open billing');
        }
    });

    it.each(['status', 'refresh', 'portal', 'checkout'] as const)('pins %s and preserves the error if session recovery also fails', async action => {
        if (action !== 'status') fetch.mockResolvedValueOnce({ userId: 'alice', state: 'expired', allowed: false, trialEndsAt: 0 });
        fetch.mockRejectedValueOnce({ statusCode: 401 });
        refreshSession.mockRejectedValueOnce(new Error('session offline'));
        const { billing } = mountBilling(false);
        await nextTick();
        const redirect = action === 'portal' || action === 'checkout';
        if (redirect) await billing.redirect(action);
        if (action === 'refresh') await billing.refresh(true);
        expect(fetch).toHaveBeenLastCalledWith('/api/billing/' + action, expect.objectContaining({
            headers: { 'x-or3-account-id': 'alice', ...(action === 'status' ? {} : { 'x-or3-cloud-intent': 'mutation' }) },
            retry: 0,
        }));
        expect(fetch).toHaveBeenCalledTimes(action === 'status' ? 1 : 2);
        expect(refreshSession).toHaveBeenCalledExactlyOnceWith({ dedupe: 'defer' });
        expect(billing.error.value).toContain(redirect ? 'Could not open billing' : 'Could not check your subscription');
        expect(billing.status.value).toBeNull();
        expect(billing.busy.value).toBe(false);
    });

    it('discards an in-flight checkout when status reveals a different owner before session commit', async () => {
        const checkout = Promise.withResolvers<{ url: string }>();
        const result = { get url(): string { throw new Error('stale redirect read'); } };
        const readUrl = vi.spyOn(result, 'url', 'get');
        fetch.mockResolvedValueOnce({ userId: 'alice', state: 'expired', allowed: false, trialEndsAt: 0 })
            .mockReturnValueOnce(checkout.promise)
            .mockResolvedValueOnce({ userId: 'bob' })
            .mockResolvedValueOnce({ userId: 'bob', state: 'expired', allowed: false, trialEndsAt: 0 });
        const { billing } = mountBilling(false);
        await nextTick();
        const pending = billing.redirect('checkout');
        await billing.redirect('checkout');
        await billing.refresh();
        expect(billing.status.value).toBeNull();
        expect(billing.error.value).toContain('Could not check your subscription');
        checkout.resolve(result);
        await pending;
        expect(readUrl).not.toHaveBeenCalled();
        expect(refreshSession).toHaveBeenCalledOnce();
        session.value.session.user.id = 'bob';
        await nextTick();
        await nextTick();
        expect(billing.status.value?.userId).toBe('bob');
        expect(billing.error.value).toBe('');
        expect(fetch.mock.calls.map(([url]) => url)).toEqual([
            '/api/billing/status', '/api/billing/checkout', '/api/billing/status', '/api/billing/status',
        ]);
    });

    it('submits just the selected interval and offer identity to checkout', async () => {
        let billing!: ReturnType<typeof useBilling>;
        fetch.mockResolvedValueOnce({ userId: 'alice', state: 'expired', offer: { id: 'current', monthlyAmountCents: 500 } })
            .mockRejectedValueOnce(new Error('stop before redirect'));
        const app = createApp(defineComponent({ setup() { billing = useBilling(); return () => null; } }));
        const host = document.createElement('div');
        app.mount(host);
        unmount = () => app.unmount();
        await nextTick();
        await billing.redirect('checkout', 'month');
        expect(fetch).toHaveBeenCalledWith('/api/billing/checkout', expect.objectContaining({
            method: 'POST', body: { interval: 'month', offerId: 'current' }, retry: 0,
        }));
    });

    it('clears the old account immediately and discards its late response, including after logout', async () => {
        const pending: Array<(value: BillingStatus) => void> = [];
        fetch.mockImplementation(() => new Promise(resolve => pending.push(resolve)));
        let billing!: ReturnType<typeof useBilling>;
        const app = createApp(defineComponent({ setup() { billing = useBilling(); return () => null; } }));
        const host = document.createElement('div');
        document.body.append(host);
        app.mount(host);
        unmount = () => { app.unmount(); host.remove(); };
        session.value.session.user.id = 'bob';
        await nextTick();
        pending[1]!({ userId: 'bob', state: 'expired' } as BillingStatus);
        await nextTick();
        expect(billing.status.value?.userId).toBe('bob');
        pending[0]!({ userId: 'alice', state: 'active' } as BillingStatus);
        await nextTick();
        expect(billing.status.value).toMatchObject({ userId: 'bob', state: 'expired' });
        session.value.session.user.id = '';
        await nextTick();
        expect(billing.status.value).toBeNull();
    });

    it('finishes Checkout reconciliation despite mount and focus status checks', async () => {
        let complete!: (value: BillingStatus) => void;
        const paid = { userId: 'alice', state: 'active', allowed: true,
            paidUntil: Date.now() + 86_400_000 } as BillingStatus;
        fetch.mockImplementation((url: string, options: { signal: AbortSignal }) => {
            if (url.endsWith('/refresh')) return new Promise((resolve, reject) => {
                complete = resolve;
                options.signal.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')), { once: true });
            });
            return Promise.resolve({ userId: 'alice', state: 'trial' } as BillingStatus);
        });
        let billing!: ReturnType<typeof useBilling>;
        let reconciliation!: Promise<void>;
        const app = createApp(defineComponent({ setup() {
            billing = useBilling();
            // BillingPanel requests this during setup on a Checkout return.
            reconciliation = billing.refresh(true);
            return () => null;
        } }));
        const host = document.createElement('div');
        document.body.append(host);
        app.mount(host);
        unmount = () => { app.unmount(); host.remove(); };
        window.dispatchEvent(new Event('focus'));
        complete(paid);
        await reconciliation;
        await nextTick();
        expect(billing.status.value).toMatchObject({ userId: 'alice', state: 'active', allowed: true });
        expect(billing.error.value).toBe('');
    });
});
