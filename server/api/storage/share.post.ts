import { createError, defineEventHandler, getHeader } from 'h3';
import { z } from 'zod';
import { maxSharedFileBytes } from '~~/shared/files/share';
import { requireCan } from '../../auth/can';
import { resolveSessionContext } from '../../auth/session';
import { requireExpectedStorageAccount } from '../../storage/gateway/expected-account';
import { getActiveStorageGatewayAdapter } from '../../storage/gateway/registry';
import { assertUserOpen } from '../../utils/account-deletion/registry';
import { isSsrAuthEnabled } from '../../utils/auth/is-ssr-auth-enabled';
import { setNoCacheHeaders } from '../../utils/headers';
import { enforceRateLimit } from '../../utils/rate-limit/enforce';
import { requireCloudMutation } from '../../utils/security/cloud-mutation';
import { readLimitedJsonBody } from '../../utils/security/limited-json-body';
import { sanitizeDownloadFilename } from '../../utils/storage/download-policy';
import { currentShare, issueShare } from '../../utils/storage/file-shares';
import { isStorageEnabled } from '../../utils/storage/is-storage-enabled';
import { readVerifiedOriginal, resolveLiveStorageId } from '../../utils/storage/live-storage';
import { requireStorageWorkspaceAccess } from '../../utils/storage/workspace-access';
import { checkSyncRateLimit, recordSyncRequest } from '../../utils/sync/rate-limiter';

const request = z.object({
    workspace: z.string().min(1).max(256),
    hash: z.string().regex(/^sha256:[0-9a-f]{64}$/),
    action: z.enum(['status', 'create', 'revoke']),
    id: z.string().regex(/^[0-9a-f]{64}$/).optional(),
});

export default defineEventHandler(async (event) => {
    setNoCacheHeaders(event);
    if (!isSsrAuthEnabled(event) || !isStorageEnabled(event)) throw createError({ statusCode: 404 });
    requireCloudMutation(event);
    const input = request.safeParse(await readLimitedJsonBody(event));
    if (!input.success || (input.data.action === 'revoke' && !input.data.id)) throw createError({ statusCode: 400 });
    const { workspace, hash, action, id } = input.data;
    const session = await resolveSessionContext(event);
    const owner = session.user?.id;
    if (!owner || !session.authenticated || !getHeader(event, 'x-or3-account-id')) throw createError({ statusCode: 401 });
    requireExpectedStorageAccount(event, owner);
    const source = { workspace, hash, owner };
    // Allow the issuer to revoke even after a downgrade or deletion of the original.
    if (action === 'revoke') return { link: currentShare(source, id) };
    assertUserOpen(owner);
    requireCan(session, 'workspace.write', { kind: 'workspace', id: workspace });
    enforceRateLimit(event, checkSyncRateLimit(owner, 'storage:download'));
    recordSyncRequest(owner, 'storage:download');
    await requireStorageWorkspaceAccess(event, session, workspace, 'workspace.write');
    if (action === 'status') return { link: currentShare(source) };
    const adapter = getActiveStorageGatewayAdapter();
    if (!adapter?.readChatAttachment) throw createError({ statusCode: 503 });
    const original = await resolveLiveStorageId(event, workspace, hash);
    if (!Number.isSafeInteger(original.sizeBytes) || original.sizeBytes < 1 || original.sizeBytes > maxSharedFileBytes)
        throw createError({ statusCode: 413 });
    const response = await adapter.readChatAttachment(event, { workspaceId: workspace, hash, storageId: original.storageId });
    const bytes = await readVerifiedOriginal(response, original.sizeBytes, hash);
    const latest = await resolveLiveStorageId(event, workspace, hash);
    if (latest.storageId !== original.storageId || latest.sizeBytes !== bytes.length) throw createError({ statusCode: 409 });
    await requireStorageWorkspaceAccess(event, session, workspace, 'workspace.write');
    assertUserOpen(owner);
    return { link: issueShare(source, sanitizeDownloadFilename(latest.name), bytes) };
});
