import { createError } from 'h3';
import type { H3Event } from 'h3';
import type { ClosurePrincipal } from './sqlite';

export interface Confirmation {
    confirmation: string;
    phrase: 'DELETE MY ACCOUNT';
    reauth?: string;
}

export interface DeletionService {
    accepting: boolean;
    isClosed(userId: string): boolean;
    identityClosed(providerId: string, providerUserId: string): boolean;
    preview(subject: ClosurePrincipal): {
        confirmation: string;
        expiresAt: number;
        providerId: string;
        personalCount: number;
        sharedCount: number;
        membershipCount: number;
        billingEnabled: boolean;
    };
    confirm(event: H3Event, subject: ClosurePrincipal, input: Confirmation): Promise<{
        receipt: string;
        acceptedAt: number;
        status: 'accepted';
        sharedReview: boolean;
    }>;
}

// The application and optional provider modules must share one authority.
// Only the paired SQLite/S3 startup path registers it.
let service: DeletionService | undefined;

export function registerDeletionService(value: DeletionService) {
    if (service) throw new Error('Account deletion already registered');
    service = value;
    return () => { if (service === value) service = undefined; };
}

export function accountDeletionEnabled() {
    return service?.accepting === true;
}

export function requireDeletionService() {
    if (!service?.accepting) throw createError({ statusCode: 404, statusMessage: 'Account deletion is unavailable' });
    return service;
}

function authority() {
    if (!service && process.env.OR3_ACCOUNT_DELETION_ENABLED === 'true') {
        throw createError({ statusCode: 503, statusMessage: 'Account status unavailable' });
    }
    return service;
}

export function accountFencingActive() {
    return Boolean(authority());
}

export function isAccountClosed(userId: string): boolean {
    return authority()?.isClosed(userId) ?? false;
}

function deny() {
    throw createError({ statusCode: 401, statusMessage: 'Account unavailable' });
}

export function assertUserOpen(userId: string) {
    if (isAccountClosed(userId)) deny();
}

export function assertAccountOpen(providerId: string, providerUserId: string, userId?: string) {
    const active = authority();
    if (active && (active.identityClosed(providerId, providerUserId) || (userId && active.isClosed(userId)))) deny();
}
