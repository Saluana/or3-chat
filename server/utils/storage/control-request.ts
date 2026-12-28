import { createError, type H3Event } from 'h3';
import type { ZodType } from 'zod';
import { resolveSessionContext } from '../../auth/session';
import { requireExpectedStorageAccount } from '../../storage/gateway/expected-account';
import { getActiveStorageGatewayAdapter } from '../../storage/gateway/registry';
import { isSsrAuthEnabled } from '../auth/is-ssr-auth-enabled';
import {
    readLimitedJsonBody,
    STORAGE_CONTROL_BODY_LIMIT_BYTES,
} from '../security/limited-json-body';
import { isStorageEnabled } from './is-storage-enabled';

export function requireStorageControl(event: H3Event) {
    if (!isSsrAuthEnabled(event) || !isStorageEnabled(event)) {
        throw createError({ statusCode: 404, statusMessage: 'Not Found' });
    }
}

export async function readStorageControlBody<T>(event: H3Event, schema: ZodType<T>) {
    const body = schema.safeParse(
        await readLimitedJsonBody(event, STORAGE_CONTROL_BODY_LIMIT_BYTES)
    );
    if (!body.success) {
        throw createError({ statusCode: 400, statusMessage: 'Invalid request' });
    }
    return body.data;
}

export async function requireStorageSession(event: H3Event) {
    const session = await resolveSessionContext(event);
    requireExpectedStorageAccount(event, session.user?.id);
    if (!session.authenticated || !session.user) {
        throw createError({ statusCode: 401, statusMessage: 'Unauthorized' });
    }
    return { session, userId: session.user.id };
}

export function requireStorageAdapter() {
    const adapter = getActiveStorageGatewayAdapter();
    if (!adapter) {
        throw createError({ statusCode: 500, statusMessage: 'Storage adapter not configured' });
    }
    return adapter;
}
