import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createApp, defineComponent, nextTick, ref } from 'vue';
import type { BillingStatus } from '../runtime/types';
import { useBilling } from '../runtime/composables/useBilling';

const fetch = vi.hoisted(() => vi.fn());
const recover = vi.fn(async () => {});
const session = ref({ session: { user: { id: 'alice' } }, cloudAccess: { enabled: false, expiresAt: 0 } });
vi.mock('ofetch', () => ({ $fetch: fetch }));
vi.mock('~/composables/auth/useSessionContext', () => ({ useSessionContext: () => ({ data: session, refresh: recover }) }));

describe('billing account switching', () => {
    let unmount: (() => void) | undefined;
    beforeEach(() => { session.value = { session: { user: { id: 'alice' } }, cloudAccess: { enabled: false, expiresAt: 0 } }; });
    afterEach(() => { unmount?.(); fetch.mockReset(); recover.mockReset(); });
    function mountBilling() {
        let billing!: ReturnType<typeof useBilling>;
        const app = createApp(defineComponent({ setup() { billing = useBilling(); return () => null; } }));
        app.mount(document.createElement('div'));
        unmount = () => app.unmount();
        return billing;
    }

    it.each(['status', 'refresh', 'portal', 'checkout'] as const)('pins %s and preserves the error if session recovery also fails', async action => {
        if (action !== 'status') fetch.mockResolvedValueOnce({ userId: 'alice', state: 'expired', allowed: false, trialEndsAt: 0 });
        fetch.mockRejectedValueOnce({ statusCode: 401 });
        recover.mockRejectedValueOnce(new Error('session offline'));
        const billing = mountBilling();
        await nextTick();
        const redirect = action === 'portal' || action === 'checkout';
        if (redirect) await billing.redirect(action);
        if (action === 'refresh') await billing.refresh(true);
        expect(fetch).toHaveBeenLastCalledWith('/api/billing/' + action, expect.objectContaining({
            headers: { 'x-or3-account-id': 'alice', ...(action === 'status' ? {} : { 'x-or3-cloud-intent': 'mutation' }) },
            retry: 0,
        }));
        expect(fetch).toHaveBeenCalledTimes(action === 'status' ? 1 : 2);
        expect(recover).toHaveBeenCalledExactlyOnceWith({ dedupe: 'defer' });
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
        const billing = mountBilling();
        await nextTick();
        const pending = billing.redirect('checkout');
        await billing.redirect('checkout');
        await billing.refresh();
        expect(billing.status.value).toBeNull();
        expect(billing.error.value).toContain('Could not check your subscription');
        checkout.resolve(result);
        await pending;
        expect(readUrl).not.toHaveBeenCalled();
        expect(recover).toHaveBeenCalledOnce();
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
