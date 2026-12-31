import { remoteDirectory } from '../../../../server/remote-access/runtime';
import { createHash } from 'node:crypto';
import type Stripe from 'stripe';
import type { BillingAccount, BillingStore } from './store';

type Session = Stripe.Checkout.Session;
type List<T> = { data: T[]; has_more: unknown };
const terminal = (status: string) => ['canceled', 'incomplete_expired'].includes(status);
const pending = () => new Error('Account billing closure requires verification.');
const id = (resource: string | { id: string } | null) => typeof resource === 'string' ? resource : resource?.id;

/** Never mistake the first page for proof. Bound requests under the account lease. */
async function pages<T extends { id: string }>(read: (cursor?: string) => Promise<List<T>>): Promise<T[]> {
    const result = new Map<string, T>();
    let cursor: string | undefined;
    for (let i = 0; i < 10; i++) {
        const page = await read(cursor);
        for (const row of page.data) {
            if (!row.id || result.has(row.id)) throw pending();
            result.set(row.id, row);
        }
        if (page.has_more === false) return Array.from(result.values());
        cursor = page.data.at(-1)?.id;
        if (!cursor || page.has_more !== true) throw pending();
    }
    throw pending();
}

function stopped(sub: Stripe.Subscription) {
    const end = sub.items.data[0]?.current_period_end;
    return terminal(sub.status) || sub.cancel_at_period_end === true ||
        (sub.cancel_at != null && sub.cancel_at > 0 && end !== undefined && sub.cancel_at <= end);
}

/** Always use the local customer binding and the complete OR3 offer history.
 * An account can share its Stripe customer with unrelated products. Do not
 * delete a customer, cancel mixed subscriptions or alter customer invoices. */
async function stopRenewals(store: BillingStore, stripe: Stripe, live: boolean, account: BillingAccount, token: string, assertClosed: () => void) {
    const customer = account.customer_id!;
    const prices = new Set((store.db.prepare('SELECT price_id AS price FROM billing_offers UNION SELECT monthly_price_id FROM billing_offers WHERE monthly_price_id IS NOT NULL').all() as { price: string }[]).map(p => p.price));
    if (!prices.size) throw pending();
    const guard = () => {
        assertClosed();
        store.assertLease(account.user_id, token);
        if (store.byCustomer(customer)?.user_id !== account.user_id) throw pending();
    };
    function owned(obj: Session | Stripe.Subscription) {
        if (id(obj.customer) !== customer || obj.livemode !== live) throw pending();
    }
    function matches(items: List<{ price: { id: string } | null }> | undefined) {
        if (!items || items.has_more !== false || !items.data.length || items.data.some(item => !item.price?.id)) throw pending();
        const match = items.data.some(item => prices.has(item.price!.id));
        if (match && items.data.length !== 1) throw pending();
        return match;
    }
    const sessions = () => pages<Session>(starting_after => {
        guard();
        return stripe.checkout.sessions.list({ customer, starting_after, status: 'open', limit: 100, expand: ['data.line_items'] });
    });
    const subscriptions = () => pages<Stripe.Subscription>(starting_after => {
        guard();
        return stripe.subscriptions.list({ customer, starting_after, status: 'all', limit: 100 });
    });
    const required = new Set<string>();
    if (account.subscription_id) required.add(account.subscription_id);
    let uncertain = false;
    // A Checkout can finish while expiration is in flight. Still stop safely
    // identified subscriptions this pass. Retry any uncertain outcome.
    const checked = new Set<string>();
    async function inspect(session: Session, tracked: boolean) {
        owned(session);
        if (session.mode !== 'subscription') {
            if (tracked) throw pending();
            return;
        }
        if (session.status === 'expired') return;
        if (!matches(session.line_items)) {
            if (tracked) throw pending();
            return;
        }
        if (session.status === 'open') {
            guard();
            await stripe.checkout.sessions.expire(session.id);
            guard();
            const current = await stripe.checkout.sessions.retrieve(session.id);
            owned(current);
            if (current.id !== session.id || current.status !== 'expired') throw pending();
        } else if (session.status === 'complete') {
            const subscription = id(session.subscription);
            if (!subscription) throw pending();
            required.add(subscription);
        } else throw pending();
    }
    try {
        for (const session of await sessions()) {
            checked.add(session.id);
            try { await inspect(session, session.id === account.checkout_session_id); }
            catch { uncertain = true; }
        }
        const known = account.checkout_session_id;
        if (known && !checked.has(known)) {
            guard();
            const session = await stripe.checkout.sessions.retrieve(known, { expand: ['line_items'] });
            if (session.id !== known) throw pending();
            await inspect(session, true);
        }
    } catch { uncertain = true; }
    let tracked: Stripe.Subscription | undefined;
    const confirmed = new Set<string>();
    for (const sub of await subscriptions()) {
        try {
            owned(sub);
            if (terminal(sub.status)) {
                if (sub.id === account.subscription_id) tracked = sub;
                confirmed.add(sub.id);
                continue;
            }
            if (!matches(sub.items)) {
                if (required.has(sub.id)) throw pending();
                continue;
            }
            if (sub.schedule || sub.pending_update) throw pending();
            if (!stopped(sub)) {
                guard();
                await stripe.subscriptions.update(sub.id, { cancel_at_period_end: true });
            }
            guard();
            const current = await stripe.subscriptions.retrieve(sub.id);
            owned(current);
            if (current.id !== sub.id || !stopped(current) || (!terminal(current.status) &&
                (!matches(current.items) || current.schedule || current.pending_update))) throw pending();
            if (sub.id === account.subscription_id) tracked = current;
            confirmed.add(sub.id);
        } catch { uncertain = true; }
    }
    if (uncertain || [...required].some(key => !confirmed.has(key))) throw pending();
    for (const session of await sessions()) {
        owned(session);
        if (session.mode === 'subscription' && matches(session.line_items)) throw pending();
    }
    guard();
    return tracked;
}

/** Caller holds the billing account lease. Keep payment records for financial
 * reconciliation and later Stripe events. Remove device/trial fingerprints,
 * temporary checkout state and discretionary grants only after verification. */
export async function closeBillingLocked(store: BillingStore, stripe: Stripe, live: boolean, userId: string, token: string, assertClosed: () => void) {
    assertClosed();
    const account = store.findAccount(userId);
    if (!account) throw pending();
    store.assertLease(userId, token);
    // If the create response was lost, the Stripe attempt can still settle
    // after the first inventory. Never replay a create during account closure.
    // Wait one maximum Checkout lifetime plus drift, then inspect again.
    const attempt = account.checkout_attempt && !account.checkout_session_id
        ? 'closure:' + createHash('sha256').update(account.checkout_attempt).digest('hex') : null;
    if (attempt) store.db.prepare('INSERT OR IGNORE INTO billing_private_settings(name,value) VALUES (?,?)')
        .run(attempt, String(Date.now() + 25 * 3_600_000));
    let tracked: Stripe.Subscription | undefined;
    if (account.customer_id) {
        tracked = await stopRenewals(store, stripe, live, account, token, assertClosed);
    } else if (account.subscription_id || account.checkout_attempt || account.checkout_session_id || account.paid_until) {
        throw pending();
    }
    store.db.transaction(() => {
        assertClosed();
        store.assertLease(userId, token);
        if (attempt) {
            const end = store.db.prepare('SELECT value FROM billing_private_settings WHERE name=?').get(attempt) as { value: string };
            if (!Number.isSafeInteger(Number(end.value)) || Date.now() < Number(end.value)) throw pending();
            store.db.prepare('DELETE FROM billing_private_settings WHERE name=?').run(attempt);
        }
        const directory = remoteDirectory();
        const binding = directory?.byOwner(userId);
        if (binding) directory!.withdraw(binding, true);
        store.db.prepare('DELETE FROM billing_trial_decisions WHERE user_id = ?').run(userId);
        store.db.prepare('DELETE FROM billing_support WHERE user_id = ?').run(userId);
        if (tracked) store.update(userId, token, {
            subscription_status: tracked.status,
            cancel_at_period_end: Number(tracked.cancel_at_period_end === true),
        });
        store.db.prepare(`UPDATE billing_accounts SET trial_ends_at = 0, trial_offer_id = NULL,
            checkout_attempt = NULL, checkout_session_id = NULL, checkout_offer_id = NULL
            WHERE user_id = ?`).run(userId);
        store.recordReconcile(userId, token, 'ok');
    }).immediate();
}
