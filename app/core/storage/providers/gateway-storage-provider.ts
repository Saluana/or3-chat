import { workspaceFetch } from '~/utils/remote-access';
import { CLOUD_MUTATION_INTENT } from '~~/shared/sync/types';
import { normalizeError, presentError, parseRetryAfter } from '~~/shared/errors';
/**
 * @module app/core/storage/providers/gateway-storage-provider
 *
 * Purpose:
 * Implements `ObjectStorageProvider` using SSR gateway endpoints for
 * presign and commit operations. Suitable for providers that cannot
 * be accessed directly from the client (e.g., S3-compatible backends
 * behind auth).
 *
 * Behavior:
 * - All operations are POST requests to `/api/storage/*` endpoints
 * - Configurable base URL for custom gateway deployments
 * - Mode is always `'gateway'` (SSR-proxied)
 *
 * Constraints:
 * - Requires SSR endpoints to be deployed
 * - Supports authenticated, workspace-scoped deletion through the SSR gateway
 * - Auth is handled by the SSR layer (cookies/session); no client-side tokens needed
 *
 * @see core/storage/types for ObjectStorageProvider interface
 * @see core/storage/providers/convex-storage-provider for the Convex-specific variant
 */
import type { ObjectStorageProvider, PresignedUrlResult } from '../types';
import { FILE_KIND_CAPABILITY } from '~~/shared/files/file-capability';
import { STORAGE_PROVIDER_IDS } from '~~/shared/cloud/provider-ids';
import { withStorageDeadline } from '../storage-request';

/**
 * Purpose:
 * Configuration for a gateway (SSR-proxied) storage provider.
 *
 * Constraints:
 * - `baseUrl` should be same-origin for cookie auth, unless your gateway
 *   explicitly supports cross-origin credentials.
 */
export interface GatewayStorageProviderConfig {
    id?: string;
    baseUrl?: string;
    displayName?: string;
}

async function requestJson<T>(
    path: string,
    body: Record<string, unknown>,
    baseUrl: string,
    signal?: AbortSignal,
    expectedUserId?: string,
): Promise<T> {
    // A custom gateway can be cross-origin. Never disclose the application
    // identity header outside our own control plane, including redirects.
    const endpoint = `${baseUrl}${path}`;
    const origin = typeof location === 'undefined' ? undefined : location.origin;
    const sameOrigin = !baseUrl || (origin && new URL(endpoint, origin).origin === origin);
    const bound = expectedUserId && sameOrigin;
    return withStorageDeadline(async requestSignal => {
        const res = await workspaceFetch(endpoint, {
            method: 'POST',
            credentials: 'include',
            ...(bound && { redirect: 'error' }),
            headers: {
                'Content-Type': 'application/json',
                'x-or3-cloud-intent': CLOUD_MUTATION_INTENT,
                ...(bound && { 'x-or3-account-id': expectedUserId }),
            },
            body: JSON.stringify(body),
            signal: requestSignal,
        });

        if (!res.ok) {
            const payload: unknown = res.status === 413 ? await res.json().catch(() => null) : null;
            const data = payload && typeof payload === 'object' && 'data' in payload ? payload.data : undefined;
            const quota = data && typeof data === 'object' && 'code' in data && data.code === 'storage_quota_exceeded';
            const metadata = normalizeError({ status: res.status, ...(quota ? { code: 'ERR_STORAGE_QUOTA_EXCEEDED' } : {}),
                retryAfterMs: parseRetryAfter(res.headers.get('retry-after')) }, { source: 'storage' });
            throw Object.assign(new Error(presentError(metadata).message), metadata);
        }

        return (await res.json()) as T;
    }, signal);
}

/**
 * Purpose:
 * Create an ObjectStorageProvider that proxies all operations through SSR
 * endpoints (a gateway).
 *
 * Behavior:
 * - Calls `/api/storage/presign-upload`, `/api/storage/presign-download`,
 *   `/api/storage/commit`, and `/api/storage/delete` using POST JSON
 * - Does not require client-managed auth tokens (relies on SSR cookies/session)
 *
 * Constraints:
 * - Requires SSR endpoints; not available in static-only builds
 */
export function createGatewayStorageProvider(
    config: GatewayStorageProviderConfig = {}
): ObjectStorageProvider {
    const baseUrl = config.baseUrl?.replace(/\/+$/, '') ?? '';
    const id = config.id ?? 'gateway';
    const displayName = config.displayName ?? 'Gateway Storage';

    return {
        id,
        displayName,
        mode: 'gateway',
        supports: {
            presignedUpload: true,
            presignedDownload: true,
            replayUploadCommit: id === STORAGE_PROVIDER_IDS.fs ||
                id === STORAGE_PROVIDER_IDS.s3 || id === STORAGE_PROVIDER_IDS.convex,
        },

        async getPresignedUploadUrl(input): Promise<PresignedUrlResult> {
            const result = await requestJson<{
                url: string;
                expiresAt: number;
                headers?: Record<string, string>;
                method?: string;
                storageId?: string;
                intentId?: string;
                reused?: true;
            }>('/api/storage/presign-upload', {
                workspace_id: input.workspaceId,
                hash: input.hash,
                mime_type: input.mimeType,
                size_bytes: input.sizeBytes,
                expected_storage_id: input.expectedStorageId,
                expires_in_ms: input.expiresInMs,
                disposition: input.disposition,
                file_kind_capability: FILE_KIND_CAPABILITY,
            }, baseUrl, input.signal, input.expectedUserId);

            return {
                url: result.url,
                expiresAt: result.reused ? 0 : result.expiresAt,
                headers: result.headers,
                method: result.method,
                storageId: result.storageId,
                intentId: result.intentId,
                ...(result.reused === true ? { reused: true } : {}),
            };
        },

        async getPresignedDownloadUrl(input): Promise<PresignedUrlResult> {
            const result = await requestJson<{
                verifiedContent?: PresignedUrlResult['verifiedContent'];
                url: string;
                expiresAt: number;
                headers?: Record<string, string>;
                method?: string;
                storageId?: string;
            }>('/api/storage/presign-download', {
                workspace_id: input.workspaceId,
                verify_content: input.verifyContent,
                hash: input.hash,
                storage_id: input.storageId,
                mime_type: input.mimeType,
                expires_in_ms: input.expiresInMs,
                disposition: input.disposition,
                file_kind_capability: FILE_KIND_CAPABILITY,
            }, baseUrl, input.signal, input.expectedUserId);

            return {
                url: result.url,
                expiresAt: result.expiresAt,
                headers: result.headers,
                method: result.method,
                storageId: result.storageId,
                verifiedContent: result.verifiedContent,
            };
        },

        async commitUpload(input): Promise<void> {
            await requestJson<{ ok: boolean }>('/api/storage/commit', {
                workspace_id: input.workspaceId,
                hash: input.hash,
                storage_id: input.storageId,
                intent_id: input.intentId,
                storage_provider_id: input.storageProviderId ?? id,
                mime_type: input.meta.mimeType,
                size_bytes: input.meta.sizeBytes,
                name: input.meta.name,
                kind: input.meta.kind,
                width: input.meta.width,
                height: input.meta.height,
                page_count: input.meta.pageCount,
                file_kind_capability: FILE_KIND_CAPABILITY,
            }, baseUrl, input.signal, input.expectedUserId);
        },

        async deleteObject(input): Promise<void> {
            await requestJson<{ ok: boolean }>('/api/storage/delete', {
                workspace_id: input.workspaceId,
                hash: input.hash,
                storage_id: input.storageId,
            }, baseUrl, input.signal, input.expectedUserId);
        },
    };
}
