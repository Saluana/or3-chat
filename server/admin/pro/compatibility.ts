import { createHmac } from 'node:crypto';
import { getQuery, type H3Event } from 'h3';
import { z } from 'zod';
import { exactVersion, type ProCompatibilityPage } from '~~/shared/pro/compatibility';
import { proSelection } from '~~/shared/shop/pro';
import { hostStatus } from './contracts';
import { installedProVersions } from './installed';
import { proError, withProLink } from './route-support';
import { failure } from './transport';

const cursor = z.string().regex(/^[A-Za-z0-9_-]{1,512}$/);
const version = z.string().refine(exactVersion);
const query = z
    .object({
        chatVersion: version,
        limit: z
            .string()
            .regex(/^(?:[1-9]|[1-4][0-9]|50)$/)
            .optional(),
        cursor: cursor.optional(),
    })
    .strict();
const digest = z.string().regex(/^(?!0{64}$)[0-9a-f]{64}$/);
const prose = (max = 512) =>
    z
        .string()
        .min(1)
        .max(max)
        .refine((v) => v === v.trim() && !/[\p{Cc}\p{Cf}]/u.test(v));
const list = z
    .array(prose(160))
    .max(32)
    .refine((values) => new Set(values).size === values.length);
const item = z
    .object({
        releaseId: proSelection.shape.releaseId,
        pluginId: z
            .string()
            .max(128)
            .regex(/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)*$/),
        version,
        envelopeDigest: digest,
        safety: z.enum(['ok', 'verification', 'safety']),
        outcome: z.enum(['passed', 'failed', 'untested']),
        testedAt: z
            .string()
            .datetime()
            .refine((v) => Date.parse(v) <= Date.now())
            .nullable(),
        configuration: prose().nullable(),
        evidenceSha256: digest.nullable(),
        requiredChanges: list,
        permissionsAdded: list,
        permissionsRemoved: list,
        backup: prose(),
        rollback: prose(),
        details: prose(1024).nullable(),
    })
    .strict()
    .refine((row) => {
        if (row.outcome === 'untested')
            return (
                !row.testedAt &&
                !row.configuration &&
                !row.evidenceSha256 &&
                !row.details &&
                !row.requiredChanges.length &&
                !row.permissionsAdded.length &&
                !row.permissionsRemoved.length
            );
        return (
            !!row.testedAt &&
            !!row.configuration &&
            !!row.evidenceSha256 &&
            !row.permissionsAdded.some((p) => row.permissionsRemoved.includes(p))
        );
    });
const page = z
    .object({
        status: hostStatus,
        chatVersion: version,
        items: z.array(item).max(50),
        nextCursor: cursor.nullable(),
    })
    .strict();

export async function proCompatibility(event: H3Event) {
    const result = await withProLink<ProCompatibilityPage>(event, async (host) => {
        const input = query.safeParse(getQuery(event));
        if (!input.success) return failure('pro-invalid-input');
        const response = await host.transport.host(
            host.token,
            'compatibility?' + new URLSearchParams(input.data),
            page
        );
        if (!response.ok) return response;
        const { status, chatVersion, items, nextCursor } = response.value;
        if (
            status.siteId !== host.link.siteId ||
            status.role !== host.link.role ||
            status.purchase.state !== 'owned'
        )
            return failure('pro-link-changed');
        const limit = Number(input.data.limit ?? 20);
        if (
            chatVersion !== input.data.chatVersion ||
            items.length > limit ||
            (nextCursor && (items.length !== limit || nextCursor === input.data.cursor)) ||
            new Set(items.map((i) => i.releaseId)).size !== items.length ||
            new Set(items.map((i) => i.envelopeDigest)).size !== items.length
        )
            return failure('pro-invalid-response');
        const covered =
            status.purchase.support === 'current' &&
            Date.parse(status.purchase.includedBefore) > Date.now();
        for (const row of items) if (!covered || row.safety !== 'ok') row.details = null;
        const linkRevision = createHmac('sha256', host.token)
            .update('or3-pro-link-v1\n' + host.registryOrigin)
            .digest('hex');
        return {
            ok: true,
            value: {
                ...response.value,
                linkRevision,
                ...(input.data.cursor ? {} : { installed: await installedProVersions(status.siteId) }),
            },
        };
    });
    return result.ok ? result.value : proError(event, result.failure);
}
