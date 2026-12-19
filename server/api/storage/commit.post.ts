/**
 * @module server/api/storage/commit.post
 *
 * Purpose:
 * Finalizes a file upload by linking a storage blob to a workspace.
 *
 * Responsibilities:
 * - Dispatches to registered StorageGatewayAdapter.
 * - Enforce `workspace.write` permissions.
 * - Enforce rate limits (`storage:commit`).
 * - Record analytics metrics.
 *
 * Architecture:
 * - Uses SSR Auth Gateway pattern.
 * - Backend agnostic (delegates via registry).
 */
import { requireCloudMutation } from '../../utils/security/cloud-mutation';
import { defineEventHandler, createError } from 'h3';
import {
    readLimitedJsonBody,
    STORAGE_CONTROL_BODY_LIMIT_BYTES,
} from '../../utils/security/limited-json-body';
import { z } from 'zod';
import { requireExpectedStorageAccount } from '../../storage/gateway/expected-account';
import { resolveSessionContext } from '../../auth/session';
import { requireStorageWorkspaceAccess } from '../../utils/storage/workspace-access';
import { requireCan } from '../../auth/can';
import { isSsrAuthEnabled } from '../../utils/auth/is-ssr-auth-enabled';
import { isStorageEnabled } from '../../utils/storage/is-storage-enabled';
import { getActiveStorageGatewayAdapter } from '../../storage/gateway/registry';
import { recordUploadComplete } from '../../utils/storage/metrics';
import {
    checkSyncRateLimit,
    recordSyncRequest,
} from '../../utils/sync/rate-limiter';
import { enforceRateLimit } from '../../utils/rate-limit/enforce';
import { classifyFileKind } from '~~/shared/files/file-kind';
import { FILE_KIND_CAPABILITY } from '~~/shared/files/file-capability';
import { requireFileKindCapability } from '../../utils/storage/file-kind-capability';

const BodySchema = z.object({
    workspace_id: z.string(),
    hash: z.string(),
    storage_id: z.string(),
    intent_id: z.string().min(1).optional(),
    storage_provider_id: z.string(),
    mime_type: z.string(),
    size_bytes: z.number().int().nonnegative(),
    name: z.string(),
    kind: z.enum(['image', 'pdf', 'file']),
    width: z.number().optional(),
    height: z.number().optional(),
    page_count: z.number().optional(),
    file_kind_capability: z.literal(FILE_KIND_CAPABILITY).optional(),
});

/**
 * POST /api/storage/commit
 *
 * Purpose:
 * Confirm that a file uploaded via presigned URL is valid and should be persisted.
 *
 * Behavior:
 * 1. Validates Session & Permission (`workspace.write`).
 * 2. Checks Rate Limit.
 * 3. Dispatches to adapter to store metadata.
 * 4. Records completion metric.
 *
 * Errors:
 * - 404: If Storage/Auth disabled.
 * - 429: Rate limit.
 * - 401: Unauthorized.
 */
export default defineEventHandler(async (event) => {
    if (!isSsrAuthEnabled(event) || !isStorageEnabled(event)) {
        throw createError({ statusCode: 404, statusMessage: 'Not Found' });
    }

    requireCloudMutation(event);

    // Commit is a small control message, never the uploaded file bytes. Bound
    // declared and streamed bytes before authentication or provider work.
    const body = BodySchema.safeParse(
        await readLimitedJsonBody(event, STORAGE_CONTROL_BODY_LIMIT_BYTES)
    );
    if (!body.success) {
        throw createError({ statusCode: 400, statusMessage: 'Invalid request' });
    }

    const session = await resolveSessionContext(event);
    requireExpectedStorageAccount(event, session.user?.id);
    requireCan(session, 'workspace.write', {
        kind: 'workspace',
        id: body.data.workspace_id,
    });

    const userId = session.user?.id;
    if (!userId) {
        throw createError({ statusCode: 401, statusMessage: 'Unauthorized' });
    }

    // Rate limiting
    const rateLimitResult = checkSyncRateLimit(userId, 'storage:commit');
    enforceRateLimit(event, rateLimitResult);

    if (
        body.data.kind === 'file' ||
        classifyFileKind(body.data.mime_type) === 'file'
    ) {
        requireFileKindCapability(body.data.file_kind_capability);
    }

    // Get storage gateway adapter from registry
    const adapter = getActiveStorageGatewayAdapter();
    if (!adapter) {
        throw createError({ statusCode: 500, statusMessage: 'Storage adapter not configured' });
    }

    // Reserve the request before provider work so concurrent calls cannot
    // all pass the same remaining rate-limit slot.
    recordSyncRequest(userId, 'storage:commit');

    if (adapter.externalStorageGenerations) {
        if (!adapter.commit || !body.data.intent_id) {
            throw createError({ statusCode: 409, statusMessage: 'Upload authorization required' });
        }
        await requireStorageWorkspaceAccess(event, session, body.data.workspace_id, 'workspace.write');
    }
    // Check if adapter supports commit
    if (adapter.commit) {
        // Dispatch to adapter
        await adapter.commit(event, body.data);
    }
    // If adapter doesn't support commit, it's a no-op (files are committed on upload)

    recordUploadComplete(body.data.size_bytes);

    return { ok: true };
});
