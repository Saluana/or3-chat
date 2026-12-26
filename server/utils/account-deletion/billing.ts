import { createHash } from 'node:crypto';

/** Optional server binding. A build without billing must not silently skip an enrolled account. */
type Closure = (userId: string) => Promise<void>;
let active: { close: Closure; binding: string } | undefined;

export function registerBillingClosure(close: Closure, binding: string) {
    if (active) throw new Error('Account billing closure already registered.');
    if (!binding) throw new Error('Invalid billing closure identity.');
    active = { close, binding };
    return () => { if (active?.close === close) active = undefined; };
}

export function requireBillingClosureReady(billingEnabled: boolean): void {
    if (billingEnabled !== Boolean(active) || (!active && (
        process.env.OR3_HOSTED_BILLING_ENABLED === 'true' || process.env.OR3_BILLING_SQLITE_PATH?.trim()
    ))) throw new Error('Account billing closure unavailable.');
}

export async function closeAccountBilling(userId: string, billingEnabled: boolean): Promise<void> {
    requireBillingClosureReady(billingEnabled);
    if (active) await active.close(userId);
}

export function accountBillingBinding(billingEnabled: boolean): string {
    requireBillingClosureReady(billingEnabled);
    return createHash('sha256').update(JSON.stringify(['or3-account-billing-v1', billingEnabled, active?.binding])).digest('hex');
}
