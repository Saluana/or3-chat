import { createHmac } from 'node:crypto';
import { createError, getQuery, type H3Event } from 'h3';
import { z } from 'zod';
import type { ProResult, ProFailure } from '~~/shared/pro/connection';
import type {
    ProAcquireRequest,
    ProAcquireResponse,
    ProReviewQuery,
    SiteProAccess,
    ProReleasePage,
    ProAcquisitionPage,
} from '~~/shared/pro/releases';
import { proAcquire, proSelection } from '~~/shared/shop/pro';
import { readLimitedJsonBody } from '../../utils/security/limited-json-body';
import { readBoundedBody } from '../../utils/plugins/connections/bounded-body';
import { acquisitionConfig } from '../../utils/plugins/acquisition/config';
import { RegistryStateStore } from '../../utils/plugins/acquisition/registry-state';
import type { RegistryResult, ResolvedRelease } from '../../utils/plugins/acquisition/registry-client';
import {
    receiptKeys,
    siteAcquisition,
    verifySiteReceipt,
} from '../../utils/plugins/acquisition/release-verify';
import { registryClientFor } from '../../utils/plugins/acquisition/route-support';
import { rememberReceipt, retainEvidence } from './evidence';
import { hostStatus } from './contracts';
import { proError, withProLink, requireProAdmin, type ProHostContext } from './route-support';
import { failure } from './transport';

const cursor = z.string().regex(/^[A-Za-z0-9_-]{1,512}$/);
const pageQuery = z
    .object({
        cursor: cursor.optional(),
        limit: z
            .string()
            .regex(/^([1-9]|[1-4][0-9]|50)$/)
            .optional(),
    })
    .strict();
const release = z
    .object({
        releaseId: proAcquire.shape.releaseId,
        pluginId: z.string().regex(/^[a-z0-9][a-z0-9._-]{0,127}$/),
        version: z.string().regex(/^[0-9A-Za-z.+-]{1,64}$/),
        publishedAt: z.string().datetime(),
        acquisitionId: proSelection.shape.acquisitionId.nullable(),
        reason: z.enum(['publication', 'critical-fix']),
        available: z.boolean(),
    })
    .strict();
const page = z.object({ status: hostStatus, nextCursor: cursor.nullable() }).strict();
const pages = {
    releases: page.extend({ releases: z.array(release).max(50) }),
    acquisitions: page.extend({
        acquisitions: z
            .array(
                release.extend({
                    acquisitionId: proSelection.shape.acquisitionId,
                    acquiredAt: z.string().datetime(),
                })
            )
            .max(50),
    }),
};

// Domain-separated opaque comparisons. Neither value authenticates a Marketplace request.
function revision(host: ProHostContext) {
    return createHmac('sha256', host.token)
        .update('or3-pro-link-v1\n' + host.registryOrigin)
        .digest('hex');
}
function matches(host: ProHostContext, input: ProAcquireRequest) {
    return host.link.siteId === input.siteId && revision(host) === input.linkRevision;
}

export function proPage(event: H3Event, kind: 'releases'): Promise<ProReleasePage | { error: ProFailure }>;
export function proPage(
    event: H3Event,
    kind: 'acquisitions'
): Promise<ProAcquisitionPage | { error: ProFailure }>;
export async function proPage(event: H3Event, kind: keyof typeof pages) {
    type Page = ProReleasePage | ProAcquisitionPage;
    const result = await withProLink<Page>(event, async (host) => {
        const query = pageQuery.safeParse(getQuery(event));
        if (!query.success) return failure('pro-invalid-input');
        const params = new URLSearchParams(query.data).toString();
        const response = await host.transport.host<
            Omit<ProReleasePage, 'linkRevision'> | Omit<ProAcquisitionPage, 'linkRevision'>
        >(host.token, kind + (params ? '?' + params : ''), pages[kind]);
        if (!response.ok) return response;
        const { status } = response.value;
        if (status.siteId !== host.link.siteId || status.role !== host.link.role)
            return failure('pro-link-changed');
        return {
            ok: true,
            value: { ...response.value, linkRevision: revision(host) },
        };
    });
    return result.ok ? result.value : proError(event, result.failure);
}

async function readKeys(origin: string) {
    try {
        const response = await fetch(origin + '/api/v1/catalog/trust/receipt-keys', {
            credentials: 'omit',
            redirect: 'error',
            cache: 'no-store',
            signal: AbortSignal.timeout(10_000),
        });
        if (!response.ok) {
            await response.body?.cancel();
            return failure('pro-unreachable');
        }
        const body = await readBoundedBody(response, { maxBytes: 128 * 1024 });
        if (!body.ok) return failure('pro-invalid-response');
        const parsed = receiptKeys.safeParse(JSON.parse(body.text));
        return parsed.success ? { ok: true as const, value: parsed.data } : failure('pro-invalid-response');
    } catch {
        return failure('pro-unreachable');
    }
}

type Saved = { resolved: ResolvedRelease; access: SiteProAccess };
async function verified(
    host: ProHostContext,
    input: ProAcquireRequest | ProAcquireResponse,
    action: 'save' | 'read',
    pluginId?: string,
    version?: string
): Promise<ProResult<Saved>> {
    if (!matches(host, input)) return failure('pro-link-changed');
    const config = acquisitionConfig();
    if (config.registryOrigin !== host.registryOrigin || !config.releaseKeys.length)
        return failure('pro-unconfigured');
    const acquisitionId = 'acquisitionId' in input ? input.acquisitionId : undefined;
    if (action === 'read' && !proSelection.shape.acquisitionId.safeParse(acquisitionId).success)
        return failure('pro-invalid-input');
    const response = action === 'read'
        ? await host.transport.host(host.token, 'acquisitions/' + acquisitionId, siteAcquisition)
        : await host.transport.host(host.token, 'acquisitions', siteAcquisition, 'POST', {
              releaseId: input.releaseId,
          });
    if (!response.ok) return response;
    const keys = await readKeys(host.registryOrigin);
    if (!keys.ok) return keys;
    const { receipt, release } = response.value;
    const p = receipt.payload;
    if (
        !verifySiteReceipt(response.value, keys.value, {
            ...input,
            issuer: host.registryOrigin,
        }) ||
        (pluginId !== undefined && p.pluginId !== pluginId) ||
        (version !== undefined && p.version !== version)
    )
        return failure('pro-invalid-response');

    const store = new RegistryStateStore();
    const state = await store.read();
    const client = registryClientFor(
        config,
        state.acceptedAdvisorySequence,
        store,
        state.acceptedAdvisoryCheckpoint,
        state.acceptedSecurityRevision
    );
    const result = await client.resolveRelease({
        expectation: {
            pluginId: p.pluginId,
            version: p.version,
            releaseId: p.releaseId,
        },
        siteEnvelope: release,
    });
    const checkpoint = result.ok ? result.value.advisoryCheckpoint : result.failure.checkpoint;
    if (checkpoint) await store.acceptAdvisoryCheckpoint(checkpoint);
    if (!result.ok) return failure(result.failure.retryable ? 'pro-unreachable' : 'pro-rejected');
    const access: SiteProAccess = {
        kind: 'site-pro',
        siteId: p.siteId,
        acquisitionId: p.acquisitionId,
        releaseId: p.releaseId,
        linkRevision: revision(host),
        envelopeDigest: p.envelopeDigest,
        reviewProof: createHmac('sha256', host.token)
            .update(
                'or3-reviewed-v1\n' +
                    JSON.stringify([
                        receipt.keyId, receipt.signature, result.value.metadataSha256,
                        ...(receipt.replacement ? [receipt.replacement.keyId, receipt.replacement.signature] : []),
                    ])
            )
            .digest('hex'),
    };
    rememberReceipt(result.value, receipt, access.reviewProof);
    return { ok: true, value: { resolved: result.value, access } };
}

export async function acquire(event: H3Event) {
    await requireProAdmin(event, true);
    const body = proAcquire.safeParse(await readLimitedJsonBody(event, 2048));
    if (!body.success || event.path.includes('?'))
        return proError(event, failure('pro-invalid-input').failure);
    const result = await withProLink(event, (host) => verified(host, body.data, 'save'));
    if (!result.ok) return proError(event, result.failure);
    return {
        ...body.data,
        acquisitionId: result.value.access.acquisitionId,
    } satisfies ProAcquireResponse;
}

function refused(retryable: boolean) {
    return {
        ok: false as const,
        failure: {
            code: retryable ? ('registry-unreachable' as const) : ('release-identity-mismatch' as const),
            message: retryable
                ? 'Marketplace unavailable. Retry this saved version.'
                : 'Check the Pro connection and review this saved version again. Its identity or safety could not be verified.',
            retryable,
        },
    };
}

/** The proof is issued to the browser only after archive inspection. Never accept a selector in its place. */
export function siteAccessFor(event: H3Event) {
    return {
        async resolve(
            access: SiteProAccess,
            pluginId: string,
            version: string
        ): Promise<RegistryResult<ResolvedRelease>> {
            const result = await withProLink(event, (host) => verified(host, access, 'read', pluginId, version));
            if (!result.ok) return refused(result.failure.retryable);
            if (
                result.value.access.reviewProof !== access.reviewProof ||
                result.value.access.envelopeDigest !== access.envelopeDigest
            )
                return refused(false);
            return { ok: true, value: result.value.resolved };
        },
        async commit(access: SiteProAccess, writePointer: () => Promise<void>) {
            const result = await withProLink(event, async (host) => {
                if (!matches(host, access)) return failure('pro-link-changed');
                await host.whileCurrent(writePointer);
                return { ok: true, value: true };
            });
            if (!result.ok) throw new Error('Check the Pro link and review this version again.');
        },
        async download(
            access: SiteProAccess,
            resolved: ResolvedRelease,
            stagingPath: string,
            resumeFromBytes = 0
        ) {
            const result = await withProLink(event, async (host) => {
                const config = acquisitionConfig();
                if (
                    !matches(host, access) ||
                    config.registryOrigin !== host.registryOrigin ||
                    resolved.document.releaseId !== access.releaseId
                )
                    return failure('pro-link-changed');
                const client = registryClientFor(config, resolved.advisorySequence);
                const value = await client.downloadArtifact({
                    resolved,
                    stagingPath,
                    resumeFromBytes,
                    siteArtifact: {
                        token: host.token,
                        acquisitionId: access.acquisitionId,
                    },
                });
                if (value.ok) await retainEvidence(access, resolved, stagingPath);
                return { ok: true, value };
            });
            return result.ok ? result.value : refused(result.failure.retryable);
        },
    };
}

export async function savedForReview(event: H3Event, pluginId: string, query: ProReviewQuery) {
    const result = await withProLink(event, (host) => verified(host, query, 'read', pluginId, query.version));
    if (!result.ok)
        throw createError({
            statusCode: result.failure.retryable ? 503 : 409,
            statusMessage: refused(result.failure.retryable).failure.message,
            data: { code: result.failure.code },
        });
    return result.value;
}

export async function reviewedDocument(
    event: H3Event,
    access: SiteProAccess,
    pluginId: string,
    version: string
) {
    const result = await siteAccessFor(event).resolve(access, pluginId, version);
    if (!result.ok)
        throw createError({
            statusCode: result.failure.retryable ? 503 : 409,
            statusMessage: result.failure.message,
        });
    return result.value.document;
}
