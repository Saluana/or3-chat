import { useState } from 'nuxt/app';

interface AccountReceipt {
    receipt: string;
    acceptedAt: number;
    status: 'accepted';
    sharedReview: boolean;
}

const key = 'or3:account-closure:receipt';
const lifetimeMs = 10 * 60_000;

export function useAccountReceipt() {
    return useState<AccountReceipt | null>(key, () => null);
}

// The receipt is a non-authorizing reference. Store only these fields in
// this tab across a sign-out reload. Never persist identity or request data.
export function parseAccountReceipt(input: unknown): AccountReceipt {
    const value = input as Partial<AccountReceipt> | null;
    if (value?.status !== 'accepted' || typeof value.receipt !== 'string' ||
        !/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i.test(value.receipt) ||
        typeof value.acceptedAt !== 'number' || !Number.isSafeInteger(value.acceptedAt) ||
        value.acceptedAt <= 0 || value.acceptedAt > 8_640_000_000_000_000 || typeof value.sharedReview !== 'boolean') {
        throw new Error('Unverified account deletion response');
    }
    return { receipt: value.receipt, acceptedAt: value.acceptedAt, status: 'accepted', sharedReview: value.sharedReview };
}

export function rememberAccountReceipt(receipt: AccountReceipt | null) {
    try {
        if (receipt) sessionStorage.setItem(key, JSON.stringify({ ...parseAccountReceipt(receipt), until: Date.now() + lifetimeMs }));
        else sessionStorage.removeItem(key);
    } catch { /* The in-memory receipt remains available when storage is disabled. */ }
}

export function recoverAccountReceipt(): AccountReceipt | null {
    try {
        const stored = sessionStorage.getItem(key);
        if (!stored) return null;
        const value = JSON.parse(stored) as { until?: unknown } | null;
        if (typeof value?.until === 'number' && Number.isSafeInteger(value.until) && value.until > Date.now() && value.until <= Date.now() + lifetimeMs) {
            return parseAccountReceipt(value);
        }
    } catch { /* Never let a stale or invalid reference prevent sign-in. */ }
    rememberAccountReceipt(null);
    return null;
}
