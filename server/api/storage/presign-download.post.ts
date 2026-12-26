/**
 * @module server/api/storage/presign-download.post
 *
 * Purpose:
 * Generates a short-lived URL for downloading a file directly from the storage provider.
 *
 * Responsibilities:
 * - Authorizes access to the file (`workspace.read`).
 * - Dispatches to registered StorageGatewayAdapter.
 * - Enforces rate limits (`storage:download`).
 * - Computes expiration time.
 */
import { defineEventHandler, createError } from 'h3';
import type { H3Event } from 'h3';
import { z } from 'zod';
import { requireExpectedStorageAccount } from '../../storage/gateway/expected-account';
import { resolveSessionContext } from '../../auth/session';
import {
    readLimitedJsonBody,
    STORAGE_CONTROL_BODY_LIMIT_BYTES,
} from '../../utils/security/limited-json-body';
import { requireCan } from '../../auth/can';
import { requireStorageWorkspaceAccess } from '../../utils/storage/workspace-access';
import { isSsrAuthEnabled } from '../../utils/auth/is-ssr-auth-enabled';
import { isStorageEnabled } from '../../utils/storage/is-storage-enabled';
import { getActiveStorageGatewayAdapter } from '../../storage/gateway/registry';
import {
    checkSyncRateLimit,
    recordSyncRequest,
} from '../../utils/sync/rate-limiter';
import { enforceRateLimit } from '../../utils/rate-limit/enforce';
import { recordDownloadStart } from '../../utils/storage/metrics';
import { setNoCacheHeaders } from '../../utils/headers';
import { resolvePresignExpiresAt } from '../../utils/storage/presign-expiry';
import { getActiveSyncGatewayAdapter } from '../../sync/gateway/registry';
import { resolveDownloadPolicy } from '../../utils/storage/download-policy';
import { classifyFileKind } from '~~/shared/files/file-kind';
import { FILE_KIND_CAPABILITY } from '~~/shared/files/file-capability';
import { requireFileKindCapability } from '../../utils/storage/file-kind-capability';

const BodySchema = z.object({
    workspace_id: z.string().trim().min(1).max(256),
    hash: z.string().trim().min(1).max(256),
    storage_id: z.string().optional(),
    verify_content: z.boolean().optional(),
    mime_type: z.string().min(1).optional(),
    expires_in_ms: z.number().int().min(1).max(86_400_000).optional(),
    disposition: z.enum(['inline', 'attachment']).optional(),
    file_kind_capability: z.literal(FILE_KIND_CAPABILITY).optional(),
});

function normalizeDownloadHash(value: string): string | null {
    const normalized = value.trim().toLowerCase();
    if (/^sha256:[0-9a-f]{64}$/.test(normalized)) return normalized;
    if (/^[0-9a-f]{64}$/.test(normalized)) return `sha256:${normalized}`;
    if (/^md5:[0-9a-f]{32}$/.test(normalized)) return normalized;
    if (/^[0-9a-f]{32}$/.test(normalized)) return `md5:${normalized}`;
    return null;
}

async function resolveLiveStorageId(
    event: H3Event,
    workspaceId: string,
    hash: string,
): Promise<{
    hash: string;
    storageId: string;
    mimeType?: string;
    name?: string;
    fileKind?: 'image' | 'pdf' | 'file';
}> {
    const canonicalHash = normalizeDownloadHash(hash);
    if (!canonicalHash) {
        throw createError({ statusCode: 400, statusMessage: 'Invalid request' });
    }

    const syncAdapter = getActiveSyncGatewayAdapter();
    if (!syncAdapter?.queryCanonicalStorage) {
        throw createError({
            statusCode: 503,
            statusMessage: 'Storage authorization is not available',
        });
    }

    const page = await syncAdapter.queryCanonicalStorage(event, {
        scope: { workspaceId },
        kind: 'live_metadata',
        hash: canonicalHash,
        limit: 1,
    });
    if (page.hasMore && !page.nextCursor) {
        throw createError({
            statusCode: 502,
            statusMessage: 'Storage authorization provider returned an invalid page',
        });
    }

    const record = page.items.find((item) => {
        if (item.kind !== 'metadata' || typeof item.storageId !== 'string') {
            return false;
        }
        if ((item as { deleted?: unknown }).deleted === true) return false;
        const recordHash = normalizeDownloadHash(item.hash);
        return recordHash === canonicalHash && item.storageId.trim().length > 0;
    });
    if (!record || record.kind !== 'metadata' || !record.storageId) {
        // Keep missing, deleted, pending, and cross-workspace hashes
        // indistinguishable to callers.
        throw createError({ statusCode: 404, statusMessage: 'File not found' });
    }

    return {
        hash: canonicalHash,
        storageId: record.storageId.trim(),
        ...(typeof record.mimeType === 'string' ? { mimeType: record.mimeType } : {}),
        ...(typeof record.name === 'string' ? { name: record.name } : {}),
        ...(record.fileKind ? { fileKind: record.fileKind } : {}),
    };
}

/**
 * POST /api/storage/presign-download
 *
 * Purpose:
 * Secure file retrieval.
 *
 * Behavior:
 * - Checks if user can read the workspace.
 * - Rate limiting to prevent scraping.
 * - Returns a temporary URL via registered StorageGatewayAdapter.
 *
 * Security:
 * - URL expires (TTL configurable).
 * - Bypasses server bandwidth by directing client to R2/S3/Convex directly.
 */
export default defineEventHandler(async (event) => {
    if (!isSsrAuthEnabled(event) || !isStorageEnabled(event)) {
        throw createError({ statusCode: 404, statusMessage: 'Not Found' });
    }

    // Prevent caching of sensitive storage presign URLs
    setNoCacheHeaders(event);

    // A presign request is a small control message; bound it before parsing,
    // ahead of authentication, so an oversized body is a 413 and never buffered.
    const body = BodySchema.safeParse(
        await readLimitedJsonBody(event, STORAGE_CONTROL_BODY_LIMIT_BYTES)
    );
    if (!body.success) {
        throw createError({ statusCode: 400, statusMessage: 'Invalid request' });
    }

    const session = await resolveSessionContext(event);
    requireExpectedStorageAccount(event, session.user?.id);
    if (!session.authenticated || !session.user) {
        throw createError({ statusCode: 401, statusMessage: 'Unauthorized' });
    }
    requireCan(session, 'workspace.read', {
        kind: 'workspace',
        id: body.data.workspace_id,
    });

    // Rate limiting
    const userId = session.user.id;
    const rateLimitResult = checkSyncRateLimit(userId, 'storage:download');
    enforceRateLimit(event, rateLimitResult);
    recordSyncRequest(userId, 'storage:download');

    const liveFile = await resolveLiveStorageId(
        event,
        body.data.workspace_id,
        body.data.hash,
    );
    if (
        liveFile.fileKind === 'file' ||
        (!liveFile.fileKind && classifyFileKind(liveFile.mimeType) === 'file')
    ) {
        requireFileKindCapability(body.data.file_kind_capability);
    }
    const downloadPolicy = resolveDownloadPolicy({
        fileKind: liveFile.fileKind,
        mimeType: liveFile.mimeType,
        filename: liveFile.name,
        requestedDisposition: body.data.disposition,
    });

    // Get storage gateway adapter from registry
    const adapter = getActiveStorageGatewayAdapter();
    if (!adapter) {
        throw createError({ statusCode: 500, statusMessage: 'Storage adapter not configured' });
    }

    if (adapter.externalStorageGenerations && body.data.storage_id && body.data.storage_id !== liveFile.storageId) {
        throw createError({ statusCode: 409, statusMessage: 'File changed. Refresh before downloading.' });
    }

    // Cached request sessions must not authorize signing after membership changes.
    await requireStorageWorkspaceAccess(event, session, body.data.workspace_id);

    // Dispatch to adapter
    const result = await adapter.presignDownload(event, {
        workspaceId: body.data.workspace_id,
        hash: liveFile.hash,
        // The canonical metadata row, not the request body, selects the
        // provider object. This prevents stale or cross-object storage IDs
        // from becoming an authority.
        storageId: liveFile.storageId,
        verifyContent: body.data.verify_content,
        mimeType: downloadPolicy.mimeType,
        expiresInMs: body.data.expires_in_ms,
        disposition: downloadPolicy.disposition,
        filename: downloadPolicy.filename,
    });

    // A signer may await remote work; discard its URL if access was removed.
    await requireStorageWorkspaceAccess(event, session, body.data.workspace_id);

    recordDownloadStart();

    const expiresAt = resolvePresignExpiresAt(result);

    return {
        url: result.url,
        expiresAt,
        disposition: downloadPolicy.disposition,
        ...(body.data.verify_content && result.verifiedContent ? { verifiedContent: result.verifiedContent } : {}),
        ...(typeof result.method === 'string' ? { method: result.method } : {}),
        ...(result.headers ? { headers: result.headers } : {}),
        storageId: typeof result.storageId === 'string' ? result.storageId : liveFile.storageId,
    };
});
