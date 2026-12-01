import { defineEventHandler } from 'h3';
import { requireAdminEnabled } from '../../../utils/admin/is-admin-enabled';
import { requireAdminApiContext } from '../../../admin/api';
import { changeWorkspaceDeletion } from '../../../admin/workspace-lifecycle';
import { enforceGenericAdminRateLimit } from '../../../admin/auth/rate-limit';
import { withAdminJournal } from '../../../admin/activity/journal';

export default defineEventHandler(async (event) => {
    requireAdminEnabled(event);
    enforceGenericAdminRateLimit(event);
    const context = await requireAdminApiContext(event, {
        mutation: true,
        superAdminOnly: true,
    });
    return changeWorkspaceDeletion(event, context, 'delete', withAdminJournal);
});
