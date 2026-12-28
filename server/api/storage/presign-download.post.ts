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
import { z } from 'zod';
import {
    readStorageControlBody,
    requireStorageAdapter,
    requireStorageControl,
    requireStorageSession,
} from '../../utils/storage/control-request';
import { requireCan } from '../../auth/can';
import { requireStorageWorkspaceAccess } from '../../utils/storage/workspace-access';
import {
    checkSyncRateLimit,
    recordSyncRequest,
} from '../../utils/sync/rate-limiter';
import { enforceRateLimit } from '../../utils/rate-limit/enforce';
import { recordDownloadStart } from '../../utils/storage/metrics';
import { setNoCacheHeaders } from '../../utils/headers';
import { resolvePresignExpiresAt } from '../../utils/storage/presign-expiry';
import { resolveLiveStorageId } from '../../utils/storage/live-storage';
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
    requireStorageControl(event);

    // Prevent caching of sensitive storage presign URLs
    setNoCacheHeaders(event);

    // A presign request is a small control message; bound it before parsing,
    // ahead of authentication, so an oversized body is a 413 and never buffered.
    const body = await readStorageControlBody(event, BodySchema);

    const { session, userId } = await requireStorageSession(event);
    requireCan(session, 'workspace.read', {
        kind: 'workspace',
        id: body.workspace_id,
    });

    // Rate limiting
    const rateLimitResult = checkSyncRateLimit(userId, 'storage:download');
    enforceRateLimit(event, rateLimitResult);
    recordSyncRequest(userId, 'storage:download');

    const liveFile = await resolveLiveStorageId(
        event,
        body.workspace_id,
        body.hash,
    );
    if (
        liveFile.fileKind === 'file' ||
        (!liveFile.fileKind && classifyFileKind(liveFile.mimeType) === 'file')
    ) {
        requireFileKindCapability(body.file_kind_capability);
    }
    const downloadPolicy = resolveDownloadPolicy({
        fileKind: liveFile.fileKind,
        mimeType: liveFile.mimeType,
        filename: liveFile.name,
        requestedDisposition: body.disposition,
    });

    // Get storage gateway adapter from registry
    const adapter = requireStorageAdapter();

    if (adapter.externalStorageGenerations && body.storage_id && body.storage_id !== liveFile.storageId) {
        throw createError({ statusCode: 409, statusMessage: 'File changed. Refresh before downloading.' });
    }

    // Cached request sessions must not authorize signing after membership changes.
    await requireStorageWorkspaceAccess(event, session, body.workspace_id);

    // Dispatch to adapter
    const result = await adapter.presignDownload(event, {
        workspaceId: body.workspace_id,
        hash: liveFile.hash,
        // The canonical metadata row, not the request body, selects the
        // provider object. This prevents stale or cross-object storage IDs
        // from becoming an authority.
        storageId: liveFile.storageId,
        verifyContent: body.verify_content,
        mimeType: downloadPolicy.mimeType,
        expiresInMs: body.expires_in_ms,
        disposition: downloadPolicy.disposition,
        filename: downloadPolicy.filename,
    });

    // A signer may await remote work; discard its URL if access was removed.
    await requireStorageWorkspaceAccess(event, session, body.workspace_id);

    recordDownloadStart();

    const expiresAt = resolvePresignExpiresAt(result);

    return {
        url: result.url,
        expiresAt,
        disposition: downloadPolicy.disposition,
        ...(body.verify_content && result.verifiedContent ? { verifiedContent: result.verifiedContent } : {}),
        ...(typeof result.method === 'string' ? { method: result.method } : {}),
        ...(result.headers ? { headers: result.headers } : {}),
        storageId: typeof result.storageId === 'string' ? result.storageId : liveFile.storageId,
    };
});
