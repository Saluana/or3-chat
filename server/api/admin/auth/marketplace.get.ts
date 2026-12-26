import { defineEventHandler, setResponseHeader } from 'h3';
import { resolveAdminRequestContext, isSuperAdmin } from '../../../admin/context';
import { requireAdminRequest } from '../../../admin/guard';
import { requireAdminEnabled } from '../../../utils/admin/is-admin-enabled';

// Dashboard visibility only. Install actions still require their own authorization.
export default defineEventHandler(async (event) => {
    requireAdminEnabled(event);
    requireAdminRequest(event);
    setResponseHeader(event, 'Cache-Control', 'no-store');
    const context = await resolveAdminRequestContext(event, { superAdminOnly: true });
    return { canInstall: context !== null && isSuperAdmin(context) };
});
