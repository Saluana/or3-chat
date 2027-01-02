import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import Stripe from 'stripe';
import { RemoteDirectory } from '../../../server/remote-access/directory';
import { BillingService } from '../runtime/server/service';
import { BillingStore } from '../runtime/server/store';
import { requiresHostedAccess } from '../runtime/server/access';
import { registerDeletionService, type DeletionService } from '../../../server/utils/account-deletion/registry';
import { accountBillingBinding, closeAccountBilling, registerBillingClosure } from '../../../server/utils/account-deletion/billing';

const config = {
    secretKey: 'sk_test_fixture', webhookSecret: 'whsec_fixture', priceId: 'price_annual', monthlyPriceId: 'price_month',
    baseUrl: 'https://or3.example', databasePath: '', syncDatabasePath: '',
};
const page = <T>(...data: T[]) => ({ data, has_more: false });
const item = (id: string) => ({ price: { id }, current_period_end: 2_000_000_000 });
const resource = { customer: 'cus_test', livemode: false };
const session = (id: string, price: string) => ({ ...resource, mode: 'subscription', id, status: 'open', line_items: page(item(price)) });
const sub = (id: string, price: string) => ({ ...resource, id, status: 'active', items: page(item(price)), cancel_at_period_end: false });

describe('account deletion and hosted billing', () => {
    let closed: boolean;
    let store: BillingStore;
    let service: BillingService;
    let stripe: Stripe;
    let release: () => void;
    let sessions: ReturnType<typeof session>[];
    let subscriptions: ReturnType<typeof sub>[];
    beforeEach(async () => {
        closed = true;
        release = registerDeletionService({ isClosed: (id: string) => closed && id === 'alice' } as DeletionService);
        store = new BillingStore(':memory:');
        stripe = new Stripe(config.secretKey);
        service = new BillingService(store, stripe, config);
        await store.exclusive('alice', async token => store.update('alice', token, { customer_id: resource.customer }));
        sessions = [];
        subscriptions = [];
        vi.spyOn(stripe.checkout.sessions, 'list').mockImplementation(() => Promise.resolve(page(...sessions.filter(s => s.status === 'open'))) as never);
        vi.spyOn(stripe.checkout.sessions, 'retrieve').mockImplementation(async id => sessions.find(s => s.id === id) as never);
        vi.spyOn(stripe.checkout.sessions, 'expire').mockImplementation(async id => {
            const entry = sessions.find(s => s.id === id)!;
            entry.status = 'expired';
            return entry as never;
        });
        vi.spyOn(stripe.subscriptions, 'list').mockImplementation(() => Promise.resolve(page(...subscriptions)) as never);
        vi.spyOn(stripe.subscriptions, 'retrieve').mockImplementation(async id => subscriptions.find(s => s.id === id) as never);
        vi.spyOn(stripe.subscriptions, 'update').mockImplementation(async id => {
            const entry = subscriptions.find(s => s.id === id)!;
            entry.cancel_at_period_end = true;
            return entry as never;
        });
    });
    afterEach(() => { release(); store.close(); vi.restoreAllMocks(); vi.useRealTimers(); vi.unstubAllEnvs(); });

    it('cancels renewal of every matching subscription, verifies expiry and never edits other products', async () => {
        sessions = [session('cs_cloud', 'price_annual'), session('cs_other', 'price_lawn')];
        subscriptions = [sub('sub_1', 'price_annual'), sub('sub_2', 'price_month'), sub('sub_shop', 'price_shop')];
        await store.exclusive('alice', async token => store.update('alice', token, {
            checkout_session_id: 'cs_cloud', subscription_id: 'sub_1', paid_until: 123456,
        }));
        await service.closeAccount('alice');
        await service.closeAccount('alice');
        expect(stripe.checkout.sessions.expire).toHaveBeenCalledExactlyOnceWith('cs_cloud');
        expect(stripe.subscriptions.update).toHaveBeenCalledTimes(2);
        expect(stripe.subscriptions.update).toHaveBeenCalledWith('sub_1', { cancel_at_period_end: true });
        expect(stripe.subscriptions.update).toHaveBeenCalledWith('sub_2', { cancel_at_period_end: true });
        expect(stripe.subscriptions.retrieve).toHaveBeenCalledTimes(4);
        expect(sessions[1]!.status).toBe('open');
        expect(subscriptions[2]!.cancel_at_period_end).toBe(false);
        expect(store.account('alice')).toMatchObject({ subscription_id: 'sub_1', paid_until: 123456, checkout_session_id: null, cancel_at_period_end: 1 });
    });

    it('retires the reserved Mac address even when the directory is disabled at closure', async () => {
        const directory = new RemoteDirectory(store.db, 'https://or3.chat', false, () => 0);
        const slug = 'm-0123456789ab';
        store.db.prepare('INSERT INTO remote_mac_bindings (slug, owner, revision, installationId) VALUES (?, ?, 1, ?)').run(slug, 'alice', 'mac');
        await service.closeAccount('alice');
        expect(directory.resolveHost(slug + '.or3.net', Date.now())).toBeUndefined();
        expect(store.db.prepare('SELECT owner, installationId FROM remote_mac_bindings WHERE slug=?').get(slug))
            .toEqual({ owner: null, installationId: null });
    });

    it('preserves terminal Stripe status without fabricating a future cancellation', async () => {
        subscriptions = [{ ...sub('sub_done', 'price_month'), status: 'canceled' }];
        await store.exclusive('alice', async token => store.update('alice', token, {
            subscription_id: 'sub_done', subscription_status: 'active', cancel_at_period_end: 1,
        }));
        await service.closeAccount('alice');
        expect(stripe.subscriptions.update).not.toHaveBeenCalled();
        expect(store.account('alice')).toMatchObject({ subscription_status: 'canceled', cancel_at_period_end: 0 });
    });

    it.each(['mixed', 'wrong customer', 'mode mismatch', 'truncated', 'missing subscription', 'schedule'])('holds ambiguous facts without touching a subscription (%s)', async kind => {
        const entry = sub('sub_1', 'price_annual');
        if (kind === 'mixed') entry.items.data.push(item('price_other'));
        if (kind === 'wrong customer') entry.customer = 'cus_other';
        if (kind === 'mode mismatch') entry.livemode = true;
        if (kind === 'truncated') entry.items.has_more = true;
        if (kind === 'schedule') Object.assign(entry, { schedule: 'sub_sched_foreign' });
        subscriptions = kind === 'missing subscription' ? [] : [entry];
        await store.exclusive('alice', async token => store.update('alice', token, { subscription_id: 'sub_1' }));
        await expect(service.closeAccount('alice')).rejects.toThrow('verification');
        expect(stripe.subscriptions.update).not.toHaveBeenCalled();
    });

    it('requires independent readback and retries a lost response without an extra mutation', async () => {
        subscriptions = [sub('sub_1', 'price_month')];
        vi.mocked(stripe.subscriptions.retrieve).mockResolvedValueOnce(sub('sub_1', 'price_month') as never);
        await expect(service.closeAccount('alice')).rejects.toThrow('verification');
        await service.closeAccount('alice');
        expect(stripe.subscriptions.update).toHaveBeenCalledTimes(1);
    });

    it('rechecks after a lost checkout create response and never issues a new checkout', async () => {
        vi.useFakeTimers();
        await store.exclusive('alice', async token => store.update('alice', token, { checkout_attempt: 'lost' }));
        await expect(service.closeAccount('alice')).rejects.toThrow('verification');
        sessions = [session('cs_late', 'price_month')];
        vi.setSystemTime(Date.now() + 26 * 3600_000);
        await service.closeAccount('alice');
        expect(stripe.checkout.sessions.expire).toHaveBeenCalledWith('cs_late');
        expect(store.account('alice').checkout_attempt).toBeNull();
    });

    it('fences new checkout and portal sessions and withholds a URL when closure races creation', async () => {
        await expect(service.checkout('alice')).rejects.toThrow('closure');
        await expect(service.portal('alice')).rejects.toThrow('closure');
        closed = false;
        await expect(service.closeAccount('alice')).rejects.toThrow();
        vi.spyOn(service, 'validatePrice').mockResolvedValue(undefined);
        vi.spyOn(stripe.checkout.sessions, 'create').mockImplementation(async () => {
            closed = true;
            const created = session('cs_late', 'price_annual');
            sessions = [created];
            return { ...created, url: 'https://checkout.stripe.com/test' } as never;
        });
        await expect(service.checkout('alice')).rejects.toThrow('closure');
        await service.closeAccount('alice');
        expect(stripe.checkout.sessions.expire).toHaveBeenCalledWith('cs_late');
    });

    it('stops a late webhook renewal without re-granting access, and preserves financial records', async () => {
        subscriptions = [sub('sub_late', 'price_month')];
        await service.webhook({ id: 'evt_1', type: 'customer.subscription.updated', data: { object: subscriptions[0] } } as Stripe.Event);
        expect(stripe.subscriptions.update).toHaveBeenCalledWith('sub_late', { cancel_at_period_end: true });
        expect(store.processed('evt_1')).toBe(true);
        expect(store.account('alice').customer_id).toBe(resource.customer);
        store.claimTrial('alice', 'alice@example.test', '192.0.2.1');
        expect(store.status('alice').allowed).toBe(false);
    });

    it('allows expired users to reach deletion but no unrelated hosted operations', () => {
        expect(requiresHostedAccess('POST', '/api/account/deletion/preview')).toBe(false);
        expect(requiresHostedAccess('POST', '/api/account/deletion/confirm')).toBe(false);
        expect(requiresHostedAccess('POST', '/api/account/deletion/extra')).toBe(true);
    });

    it('fails closed on unavailable or changed billing bindings', async () => {
        vi.stubEnv('OR3_BILLING_SQLITE_PATH', '');
        vi.stubEnv('OR3_HOSTED_BILLING_ENABLED', 'false');
        const noBilling = accountBillingBinding(false);
        await expect(closeAccountBilling('alice', true)).rejects.toThrow();
        const close = vi.fn(async () => {});
        const uninstall = registerBillingClosure(close, 'fixture');
        try {
            expect(accountBillingBinding(true)).not.toBe(noBilling);
            await expect(closeAccountBilling('alice', false)).rejects.toThrow();
            await closeAccountBilling('alice', true);
            expect(close).toHaveBeenCalledExactlyOnceWith('alice');
        } finally { uninstall(); }
    });
});
