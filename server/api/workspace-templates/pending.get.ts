import { defineEventHandler, setResponseHeader } from 'h3';
import { requireWorkspaceSession } from '../workspaces/_helpers';
import { templateHostEnabled } from '../../workspace-templates/access';
import { pendingSetups } from '../../workspace-templates/setup';

export default defineEventHandler(async event => {
    setResponseHeader(event, 'Cache-Control', 'no-store');
    if (!templateHostEnabled(event)) return null;
    const session = await requireWorkspaceSession(event);
    const [pending] = await pendingSetups(event, session.user!.id);
    return pending ? { slug: pending.slug, id: pending.id, account: session.user!.id } : null;
});
