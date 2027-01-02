/**
 * @module server/api/storage/presign-upload.post
 *
 * Purpose:
 * Generates a short-lived URL for uploading a file directly to the storage provider.
 *
 * Responsibilities:
 * - Authorizes write access (`workspace.write`).
 * - Validates file constraints (Size, MIME type).
 * - Enforces rate limits (`storage:upload`).
 * - Dispatches to registered StorageGatewayAdapter.
 */
import { requireCloudMutation } from '../../utils/security/cloud-mutation';
import {
    readStorageControlBody,
    requireStorageAdapter,
    requireStorageControl,
    requireStorageSession,
} from '../../utils/storage/control-request';
import { defineEventHandler, createError } from 'h3';
import { z } from 'zod';
import { useRuntimeConfig } from '#imports';
import { requireCan } from '../../auth/can';
import { requireStorageWorkspaceAccess } from '../../utils/storage/workspace-access';
import { readFilePolicy } from '../../utils/storage/file-policy';
import { requireNotPaused } from '../../admin/pauses';
import { DEFAULT_STORAGE_ALLOWED_MIME_TYPES } from '~~/shared/config/constants';
import {
    checkAndRecordSyncRateLimit,
} from '../../utils/sync/rate-limiter';
import { enforceRateLimit } from '../../utils/rate-limit/enforce';
import { recordUploadStart } from '../../utils/storage/metrics';
import { setNoCacheHeaders } from '../../utils/headers';
import { getWorkspaceStorageUsageSnapshot } from '../../utils/storage/quota';
import { normalizeStorageHash } from '../../utils/storage/normalize-hash';
import { classifyFileKind } from '~~/shared/files/file-kind';
import { FILE_KIND_CAPABILITY } from '~~/shared/files/file-capability';
import {
    requireFileKindCapability,
} from '../../utils/storage/file-kind-capability';

const BodySchema = z.object({
    workspace_id: z.string().trim().min(1).max(256),
    hash: z.string().trim().min(1).max(256),
    mime_type: z.string().trim().min(1).max(255),
    size_bytes: z.number().int().nonnegative(),
    expected_storage_id: z.string().min(1).max(2048).optional(),
    expires_in_ms: z.number().int().min(1).max(86_400_000).optional(),
    disposition: z.enum(['inline', 'attachment']).optional(),
    file_kind_capability: z.literal(FILE_KIND_CAPABILITY).optional(),
});

function normalizeMimeType(value: string): string {
    return value.split(';', 1)[0]?.trim().toLowerCase() || '';
}

function toPositiveFiniteNumber(value: unknown): number | undefined {
    if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
        return value;
    }
    if (typeof value === 'string') {
        const parsed = Number(value);
        if (Number.isFinite(parsed) && parsed > 0) {
            return parsed;
        }
    }
    return undefined;
}

/**
 * POST /api/storage/presign-upload
 *
 * Purpose:
 * Authorize an upload intent.
 *
 * Behavior:
 * 1. Checks permissions.
 * 2. Checks strict file size limit (from config).
 * 3. Checks the built-in MIME allowlist unless the explicit admin
 *    `allowAnyFileType` setting is enabled.
 * 4. Returns signed URL via registered StorageGatewayAdapter.
 *
 * Constraints:
 * - Max file size: `or3Config.limits.maxCloudFileSizeBytes`.
 * - Allowed Types: Images, PDF, Text/Markdown by default.
 * - Empty files are valid when their size is zero.
 */
export default defineEventHandler(async (event) => {
    requireStorageControl(event);

    // Prevent caching of sensitive storage presign URLs
    setNoCacheHeaders(event);

    requireCloudMutation(event);

    // A presign request is a small control message; bound it before parsing,
    // ahead of authentication, so an oversized body is a 413 and never buffered.
    const body = await readStorageControlBody(event, BodySchema);

    const { session, userId } = await requireStorageSession(event);
    requireCan(session, 'workspace.write', {
        kind: 'workspace',
        id: body.workspace_id,
    });

    const runtimeConfig = useRuntimeConfig(event);
    const storageConfig = runtimeConfig.storage as
        | {
              allowedMimeTypes?: unknown;
              allowAnyFileType?: unknown;
              workspaceQuotaBytes?: unknown;
          }
        | undefined;

    // Rate limiting
    const rateLimitResult = checkAndRecordSyncRateLimit(userId, 'storage:upload');
    enforceRateLimit(event, rateLimitResult);

    // Private admin settings override the initial configured workspace limit.
    const MAX_FILE_SIZE = (await readFilePolicy(event, body.workspace_id)).maxUploadBytes;
    if (body.size_bytes > MAX_FILE_SIZE) {
        throw createError({
            statusCode: 413,
            statusMessage: `File size exceeds maximum of ${MAX_FILE_SIZE} bytes`
        });
    }

    // MIME type allowlist check (runtime configurable)
    const configuredAllowlist =
        Array.isArray(storageConfig?.allowedMimeTypes) &&
        storageConfig.allowedMimeTypes.length > 0
            ? storageConfig.allowedMimeTypes
            : [...DEFAULT_STORAGE_ALLOWED_MIME_TYPES];
    const allowedMimeTypes = new Set(
        configuredAllowlist.map((mime) => normalizeMimeType(mime))
    );
    const requestedMime = normalizeMimeType(body.mime_type);

    const allowAnyFileType = storageConfig?.allowAnyFileType === true;
    if (!allowAnyFileType && !allowedMimeTypes.has(requestedMime)) {
        throw createError({
            statusCode: 415,
            statusMessage: `MIME type ${body.mime_type} not allowed`
        });
    }

    if (classifyFileKind(requestedMime) === 'file') {
        requireFileKindCapability(body.file_kind_capability);
    }

    // Operator pause of new uploads. Downloads and already issued upload links are unaffected.
    await requireNotPaused(event, 'uploads');

    // Get storage gateway adapter from registry
    const adapter = requireStorageAdapter();

    const expectedStorageId = body.expected_storage_id;
    if (expectedStorageId && !adapter.externalStorageGenerations) {
        throw createError({ statusCode: 409, statusMessage: 'Generation restore unavailable' });
    }

    // Shared Mac members always have a file budget. Respect a smaller operator limit.
    const configuredQuota = toPositiveFiniteNumber(
        storageConfig?.workspaceQuotaBytes
    );
    const workspaceQuotaBytes = event.context.remoteMember
        ? Math.min(configuredQuota ?? Infinity, 1024 ** 3)
        : configuredQuota;
    if (workspaceQuotaBytes !== undefined && adapter.atomicUploadQuota !== 'retained-v1') {
        const usage = await getWorkspaceStorageUsageSnapshot(
            event,
            body.workspace_id
        );
        const hashKey = normalizeStorageHash(body.hash, ['sha256']);
        const alreadyStored = usage.filesByHash.has(hashKey);
        const committedAndReservedBytes = usage.usedBytes + usage.reservedBytes;
        const projectedBytes = alreadyStored
            ? committedAndReservedBytes
            : committedAndReservedBytes + body.size_bytes;
        if (projectedBytes > workspaceQuotaBytes) {
            throw createError({
                statusCode: 413,
                statusMessage:
                    `Workspace storage quota exceeded (` +
                    `${projectedBytes} > ${workspaceQuotaBytes} bytes)`,
            });
        }
    }

    // Quota reads can suspend beyond a cached request session's membership.
    await requireStorageWorkspaceAccess(event, session, body.workspace_id, 'workspace.write');

    // Dispatch to adapter
    const result = await adapter.presignUpload(event, {
        workspaceId: body.workspace_id,
        hash: body.hash,
        mimeType: body.mime_type,
        sizeBytes: body.size_bytes,
        expiresInMs: body.expires_in_ms,
        disposition: body.disposition,
        workspaceQuotaBytes,
        ...(expectedStorageId ? { expectedStorageId } : {}),
    });

    // Do not deliver an upload authority after the writer was removed/demoted.
    await requireStorageWorkspaceAccess(event, session, body.workspace_id, 'workspace.write');

    if ((expectedStorageId && (!result.reused || result.storageId !== expectedStorageId)) ||
        (result.reused && (!adapter.externalStorageGenerations || result.url !== '' || !result.storageId))) {
        throw createError({ statusCode: 409, statusMessage: 'Generation verification required' });
    }
    if (!result.reused) recordUploadStart();

    return {
        url: result.url,
        ...(result.reused ? { reused: true } : {}),
        expiresAt: result.expiresAt,
        disposition: body.disposition,
        ...(typeof result.method === 'string' ? { method: result.method } : {}),
        ...(result.headers ? { headers: result.headers } : {}),
        ...(typeof result.storageId === 'string' ? { storageId: result.storageId } : {}),
        ...(typeof result.intentId === 'string' ? { intentId: result.intentId } : {}),
    };
});
