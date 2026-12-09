import { createError, defineEventHandler, getHeader, getQuery, setResponseHeader } from 'h3';
import { useRuntimeConfig } from '#imports';
import { requireCan } from '../../auth/can';
import { getAuthorizationRevision, resolveSessionContext } from '../../auth/session';
import { getAuthWorkspaceStore } from '../../auth/store/registry';
import { requireCloudAccess } from '../../cloud/access';
import { getActiveSyncGatewayAdapter } from '../../sync/gateway/registry';
import { isSsrAuthEnabled } from '../../utils/auth/is-ssr-auth-enabled';
import { setNoCacheHeaders } from '../../utils/headers';
import { checkRateLimit } from '../../utils/rate-limit';
import { isSyncEnabled } from '../../utils/sync/is-sync-enabled';
import { documentPreviewSchema } from '~~/shared/sync/document-preview';

const validId = (value: unknown): value is string =>
    typeof value === 'string' && value.length > 0 && value.length <= 200 &&
    !/[\p{Cc}\p{Cs}]/u.test(value);

/** Read-only preview: no sync reads/writes, storage grants or editable data. */
export default defineEventHandler(async event => {
    setNoCacheHeaders(event);
    if (!isSsrAuthEnabled(event) || !isSyncEnabled(event)) {
        throw createError({ statusCode: 404, statusMessage: 'Not Found' });
    }
    const { workspace_id: workspaceId, document_id: documentId } = getQuery(event);
    if (!validId(workspaceId) || !validId(documentId)) {
        throw createError({ statusCode: 400, statusMessage: 'Invalid document preview request' });
    }

    const session = await resolveSessionContext(event);
    const principalId = session.user?.id;
    if (!session.authenticated || !principalId || getHeader(event, 'x-or3-account-id') !== principalId) {
        throw createError({ statusCode: 401, statusMessage: 'Unauthorized' });
    }
    const resource = { kind: 'workspace' as const, id: workspaceId };
    requireCan(session, 'workspace.read', resource);
    if (!await checkRateLimit(`sync-document-preview:${principalId}`, { max: 20, window: 60 })) {
        setResponseHeader(event, 'Retry-After', 60);
        throw createError({ statusCode: 429, statusMessage: 'Too many document previews' });
    }

    const adapter = getActiveSyncGatewayAdapter();
    if (typeof adapter?.readDocumentPreview !== 'function') throw createError({ statusCode: 404, statusMessage: 'Not Found' });

    const config = useRuntimeConfig(event);
    const storeId = config.sync.provider || config.public.sync.provider || 'convex';
    const store = getAuthWorkspaceStore(storeId);
    if (!store) throw createError({ statusCode: 503, statusMessage: 'Document preview unavailable' });
    const revision = () => getAuthorizationRevision(session.provider ?? '', session.providerUserId ?? '', storeId);
    const authorizedAt = session.authorizationRevision;
    const deny = () => createError({ statusCode: 403, statusMessage: 'Forbidden' });
    const verifyAccess = async () => {
        if (authorizedAt !== revision()) throw deny();
        await requireCloudAccess(event, session);
        const memberships = await store.listUserWorkspaces(principalId).catch(() => {
            throw createError({ statusCode: 503, statusMessage: 'Document preview unavailable' });
        });
        const active = memberships.find(workspace => workspace.isActive) ?? memberships[0];
        if (authorizedAt !== revision() || active?.id !== workspaceId || active.role !== session.role) throw deny();
        requireCan(session, 'workspace.read', resource);
    };

    await verifyAccess();
    const signal = AbortSignal.timeout(3_000);
    // Some database drivers can check the signal only after their query returns.
    // Bound the HTTP wait even when the underlying query is still finishing.
    const deadline = new Promise<never>((_, reject) => {
        signal.addEventListener('abort', () => reject(signal.reason), { once: true });
    });
    let result;
    try {
        result = await Promise.race([deadline, adapter.readDocumentPreview(event, { workspaceId, principalId, documentId, signal })]);
    } catch {
        throw createError({ statusCode: 503, statusMessage: 'Document preview unavailable' });
    }
    await verifyAccess();
    if (signal.aborted) throw createError({ statusCode: 503, statusMessage: 'Document preview unavailable' });
    const parsed = documentPreviewSchema.safeParse(result);
    if (!parsed.success || parsed.data.workspaceId !== workspaceId || parsed.data.documentId !== documentId) {
        throw createError({ statusCode: 404, statusMessage: 'Not Found' });
    }
    return parsed.data;
});
