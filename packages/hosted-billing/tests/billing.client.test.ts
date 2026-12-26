import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createApp, defineComponent, nextTick, ref } from 'vue';
import type { BillingStatus } from '../runtime/types';
import { useBilling } from '../runtime/composables/useBilling';

const fetch = vi.hoisted(() => vi.fn());
const session = ref({ session: { user: { id: 'alice' } } });
const checking = ref(false);
const sessionError = ref<Error | null>(null);
const refreshSession = vi.fn();
vi.mock('ofetch', () => ({ $fetch: fetch }));
vi.mock('~/composables/auth/useSessionContext', () => ({ useSessionContext: () => ({ data: session, pending: checking, error: sessionError, refresh: refreshSession }) }));

describe('billing account switching', () => {
    let unmount: (() => void) | undefined;
    beforeEach(() => { session.value = { session: { user: { id: 'alice' } } }; });
    afterEach(() => {
        vi.unstubAllGlobals();
        unmount?.();
        fetch.mockReset();
        refreshSession.mockReset();
        checking.value = false;
        sessionError.value = null;
        vi.useRealTimers();
    });

    function mountBilling() {
        let billing!: ReturnType<typeof useBilling>;
        fetch.mockReturnValueOnce(new Promise(() => {}));
        const app = createApp(defineComponent({ setup() { billing = useBilling(); return () => null; } }));
        app.mount(document.createElement('div'));
        unmount = () => app.unmount();
        const assign = vi.fn();
        vi.stubGlobal('window', { location: { assign }, removeEventListener: window.removeEventListener.bind(window) });
        return { billing, assign };
    }

    function commit(id: string) {
        session.value = { session: { user: { id } } };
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
        session.value = { session: { user: { id: 'bob' } } };
        await nextTick();
        pending[1]!({ userId: 'bob', state: 'expired' } as BillingStatus);
        await nextTick();
        expect(billing.status.value?.userId).toBe('bob');
        pending[0]!({ userId: 'alice', state: 'active' } as BillingStatus);
        await nextTick();
        expect(billing.status.value).toMatchObject({ userId: 'bob', state: 'expired' });
        session.value = { session: { user: { id: '' } } };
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
