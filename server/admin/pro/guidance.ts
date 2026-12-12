import { createHmac } from 'node:crypto';
import { getQuery, type H3Event } from 'h3';
import { z } from 'zod';
import type { ProGuidancePage } from '~~/shared/pro/guidance';
import { proSelection } from '~~/shared/shop/pro';
import { hostStatus } from './contracts';
import { proError, withProLink } from './route-support';
import { failure } from './transport';

const cursor = z.string().regex(/^[A-Za-z0-9_-]{1,512}$/);
const query = z
    .object({
        cursor: cursor.optional(),
        limit: z
            .string()
            .regex(/^(?:[1-9]|[1-4][0-9]|50)$/)
            .optional(),
    })
    .strict();
const item = z
    .object({
        releaseId: proSelection.shape.releaseId,
        pluginId: z.string().regex(/^[a-z0-9][a-z0-9._-]{0,127}$/),
        version: z.string().regex(/^[0-9A-Za-z.+-]{1,64}$/),
        publishedAt: z.string().datetime(),
        firstPublishedAt: z.string().datetime().nullable(),
        acquisitionId: proSelection.shape.acquisitionId.nullable(),
        state: z.enum(['included', 'outside-window', 'blocked']),
        blockReason: z.enum(['safety', 'verification']).nullable(),
        access: z
            .object({
                free: z.boolean(),
                individual: z.boolean(),
                plusIncluded: z.boolean(),
            })
            .strict()
            .nullable(),
    })
    .strict()
    .refine((row) => {
        if (
            row.firstPublishedAt &&
            (!row.access || Date.parse(row.firstPublishedAt) > Date.parse(row.publishedAt))
        )
            return false;
        if (row.state === 'blocked') return !!row.blockReason && !!row.acquisitionId && !row.access;
        return !row.blockReason && (row.state === 'included' || (!!row.access && !row.acquisitionId));
    });
const page = z
    .object({
        status: hostStatus,
        items: z.array(item).max(50),
        nextCursor: cursor.nullable(),
    })
    .strict();

export async function proGuidance(event: H3Event) {
    const result = await withProLink<ProGuidancePage>(event, async (host) => {
        const input = query.safeParse(getQuery(event));
        if (!input.success) return failure('pro-invalid-input');
        const params = new URLSearchParams(input.data).toString();
        const response = await host.transport.host(
            host.token,
            'guidance' + (params ? '?' + params : ''),
            page
        );
        if (!response.ok) return response;
        const { status, items } = response.value;
        if (status.siteId !== host.link.siteId || status.role !== host.link.role)
            return failure('pro-link-changed');
        if (
            items.length > Number(input.data.limit ?? 20) ||
            new Set(items.map((i) => i.releaseId)).size !== items.length
        )
            return failure('pro-invalid-response');
        // Match the release page's opaque link revision, including after same-site replacement.
        const linkRevision = createHmac('sha256', host.token)
            .update('or3-pro-link-v1\n' + host.registryOrigin)
            .digest('hex');
        return { ok: true, value: { ...response.value, linkRevision } };
    });
    return result.ok ? result.value : proError(event, result.failure);
}
