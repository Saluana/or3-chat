/**
 * @module server/api/admin/auth/session.get
 *
 * Purpose:
 * Verifies the validity of the current admin session.
 *
 * Responsibilities:
 * - Checks for valid admin JWT cookie
 * - Returns the admin "kind" (e.g. super_admin, workspace_admin)
 */
import { defineEventHandler } from 'h3';
import { requireAdminApiContext } from '../../../admin/api';
import { requireAdminEnabled } from '../../../utils/admin/is-admin-enabled';

/**
 * GET /api/admin/auth/session
 *
 * Purpose:
 * Used by the client-side Admin UI to gate route access.
 *
 * Behavior:
 * - Returns 200 { authenticated: true } if session is valid.
 * - Throws 401/404 if invalid or disabled.
 *
 * Use Cases:
 * - Route guards in Nuxt
 * - Initial app hydration
 */
export default defineEventHandler(async (event) => {
    requireAdminEnabled(event);

    const context = await requireAdminApiContext(event, {
        ownerOnly: true,
        allowWorkspaceAdmin: true,
    });

    return {
        authenticated: true,
        kind: context.principal.kind,
        workspace: context.principal.kind === 'workspace_admin' ? context.session?.workspace ?? null : null,
    };
});
