import { createError, getQuery, getRouterParam, setResponseHeader, type H3Event } from 'h3';
import type { ZodType } from 'zod';
import { ShopPluginIdSchema } from '~~/shared/shop/contracts';
import { checkRateLimit } from '../utils/rate-limit';
import { requireCloudMutation } from '../utils/security/cloud-mutation';
import { readLimitedJsonBody } from '../utils/security/limited-json-body';
import { requireShopVisitor, type ShopVisitor } from './service';

export async function shopRead(event: H3Event): Promise<ShopVisitor> {
    setResponseHeader(event, 'Cache-Control', 'no-store');
    return requireShopVisitor(event);
}

export function shopPluginId(event: H3Event): string {
    const parsed = ShopPluginIdSchema.safeParse(getRouterParam(event, 'pluginId'));
    if (!parsed.success) throw createError({ statusCode: 400, statusMessage: 'Invalid plugin id' });
    return parsed.data;
}

export function shopPage<T>(event: H3Event, items: readonly T[]) {
    const pageSize = 24;
    const requested = Math.floor(Number(getQuery(event).page));
    const page = Number.isSafeInteger(requested) && requested > 0 ? requested : 1;
    return { items: items.slice((page - 1) * pageSize, page * pageSize), total: items.length, page, pageSize };
}

/** The body names the workspace the person was looking at, so nothing lands in another one. */
export async function shopChange<T extends { workspaceId: string }>(event: H3Event, schema: ZodType<T>) {
    setResponseHeader(event, 'Cache-Control', 'no-store');
    requireCloudMutation(event);
    const visitor = await requireShopVisitor(event);
    if (!(await checkRateLimit(`shop:change:${visitor.userId}`, { window: 60, max: 30 }))) {
        throw createError({ statusCode: 429, statusMessage: 'Too many changes. Wait a minute and try again.' });
    }
    const body = schema.safeParse(await readLimitedJsonBody(event));
    if (!body.success) throw createError({ statusCode: 400, statusMessage: 'Refresh the page and try again.' });
    if (body.data.workspaceId !== visitor.workspaceId) {
        throw createError({
            statusCode: 409,
            statusMessage: 'You switched workspaces. Open the plugin again to continue.',
            data: { code: 'workspace_changed' },
        });
    }
    return { visitor, body: body.data };
}
