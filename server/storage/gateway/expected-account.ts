import { createError, getHeader, type H3Event } from 'h3';

/** A queued grant must never execute as the account that replaced its owner. */
export function requireExpectedStorageAccount(event: H3Event, userId: string | undefined): void {
    const expected = getHeader(event, 'x-or3-account-id');
    if (expected !== undefined && (!userId || expected !== userId)) {
        throw createError({ statusCode: 401, statusMessage: 'Workspace session changed' });
    }
}
