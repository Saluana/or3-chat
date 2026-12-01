import { createError, getRouterParam, readBody, type H3Event } from 'h3';
import type { ZodType } from 'zod';

export function parseAdminInput<T>(schema: ZodType<T>, input: unknown, statusMessage = 'Invalid request'): T {
    const parsed = schema.safeParse(input);
    if (!parsed.success) throw createError({ statusCode: 400, statusMessage });
    return parsed.data;
}

export async function readPluginPackageMutation<T>(
    event: H3Event,
    schema: ZodType<T>,
    statusMessage = 'Invalid request'
) {
    const pluginId = getRouterParam(event, 'pluginId');
    const body = parseAdminInput(schema, await readBody(event), statusMessage);
    if (!pluginId) throw createError({ statusCode: 400, statusMessage });
    return { pluginId, body };
}
