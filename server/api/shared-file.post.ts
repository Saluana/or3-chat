import { createError, defineEventHandler, getHeader, setHeaders } from 'h3';
import { assertUserOpen } from '../utils/account-deletion/registry';
import { isSsrAuthEnabled } from '../utils/auth/is-ssr-auth-enabled';
import { readLimitedJsonBody } from '../utils/security/limited-json-body';
import { claimShare } from '../utils/storage/file-shares';
import { isStorageEnabled } from '../utils/storage/is-storage-enabled';
import { requireStorageWorkspaceAccess } from '../utils/storage/workspace-access';

export default defineEventHandler(async (event) => {
    setHeaders(event, { 'Cache-Control': 'private, no-store', 'Referrer-Policy': 'no-referrer',
        'X-Content-Type-Options': 'nosniff', 'Content-Security-Policy': "default-src 'none'; sandbox" });
    const unavailable = createError({ statusCode: 404, statusMessage: 'Link unavailable' });
    if (!isSsrAuthEnabled(event) || !isStorageEnabled(event) ||
        getHeader(event, 'content-type') !== 'application/json') throw unavailable;
    const input = await readLimitedJsonBody<{ token?: unknown } | null>(event, 256);
    if (typeof input?.token !== 'string') throw unavailable;
    const file = await claimShare(input.token, async ({ owner, workspace }) => {
        // Recheck the issuer's membership. The recipient gets no session
        // and cannot use this grant for any storage gateway operation.
        await requireStorageWorkspaceAccess(event, { authenticated: true, user: { id: owner } }, workspace, 'workspace.write');
        assertUserOpen(owner);
    }).catch(() => undefined);
    if (!file) throw unavailable;
    setHeaders(event, { 'Content-Type': 'application/octet-stream',
        'Content-Disposition': "attachment; filename*=UTF-8''" + encodeURIComponent(file.name).replace(/'/g, '%27') });
    return file.bytes;
});
