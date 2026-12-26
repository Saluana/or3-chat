import { resolve } from 'node:path';

/** The toggle only prevents new automatic claims; it never revokes existing access. */
export function automaticTrialsEnabled(env = process.env): boolean {
    return env.OR3_BILLING_TRIALS_ENABLED !== 'false';
}

export function freeConnectorsDefault(env = process.env): boolean {
    return env.OR3_BILLING_FREE_CONNECTORS_ENABLED === 'true';
}

export interface BillingConfig {
    secretKey: string;
    webhookSecret: string;
    priceId: string;
    monthlyPriceId?: string;
    managedPayments?: boolean;
    baseUrl: string;
    databasePath: string;
    syncDatabasePath: string;
}

export function readBillingConfig(env = process.env): BillingConfig {
    const secretKey = env.OR3_BILLING_STRIPE_SECRET_KEY?.trim() || '';
    const webhookSecret = env.OR3_BILLING_STRIPE_WEBHOOK_SECRET?.trim() || '';
    const priceId = env.OR3_BILLING_STRIPE_PRICE_ID?.trim() || '';
    if (!/^(?:rk|sk)_(?:test|live)_/.test(secretKey) || !webhookSecret.startsWith('whsec_') || !priceId.startsWith('price_')) {
        throw new Error('Hosted billing requires OR3_BILLING_STRIPE_SECRET_KEY, OR3_BILLING_STRIPE_WEBHOOK_SECRET and OR3_BILLING_STRIPE_PRICE_ID.');
    }
    const monthlyPriceId = env.OR3_BILLING_STRIPE_MONTHLY_PRICE_ID?.trim() || undefined;
    if (monthlyPriceId && (!/^price_[A-Za-z0-9_]{1,190}$/.test(monthlyPriceId) || monthlyPriceId === priceId)) {
        throw new Error('Use a distinct monthly Stripe price ID.');
    }
    const managed = env.OR3_BILLING_STRIPE_MANAGED_PAYMENTS_ENABLED?.trim() || 'false';
    if (!['true', 'false'].includes(managed)) throw new Error('Set Managed Payments to true or false.');
    const url = new URL(env.OR3_BILLING_BASE_URL || '');
    if (url.username || url.password || url.search || url.hash || url.pathname !== '/' ||
        (url.protocol !== 'https:' && !(url.protocol === 'http:' && ['localhost', '127.0.0.1'].includes(url.hostname)))) {
        throw new Error('OR3_BILLING_BASE_URL must be an HTTPS origin (HTTP localhost is allowed for testing).');
    }
    if (!env.OR3_BILLING_SQLITE_PATH?.trim()) throw new Error('Set OR3_BILLING_SQLITE_PATH to a persistent private billing database path.');
    if (!env.OR3_SQLITE_DB_PATH || env.OR3_SQLITE_DB_PATH === ':memory:' ||
        (env.OR3_SQLITE_DRIVER && !['better-sqlite3', 'node'].includes(env.OR3_SQLITE_DRIVER))) {
        throw new Error('Hosted billing requires a persistent OR3_SQLITE_DB_PATH using the better-sqlite3 driver.');
    }
    const databasePath = resolve(env.OR3_BILLING_SQLITE_PATH);
    const syncDatabasePath = resolve(env.OR3_SQLITE_DB_PATH);
    if (databasePath === syncDatabasePath) throw new Error('Use a separate billing database file; canonical sync tables remain provider-owned.');
    return { secretKey, webhookSecret, priceId, monthlyPriceId, managedPayments: managed === 'true', baseUrl: url.origin, databasePath, syncDatabasePath };
}
