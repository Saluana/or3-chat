import { defineEventHandler, setResponseHeader } from 'h3';
import { requireWorkspaceSession } from '../workspaces/_helpers';
import { templateHostEnabled } from '../../workspace-templates/access';
import { pendingSetups, useKey, type SetupRecord } from '../../workspace-templates/setup';
import { parseRecord, templateStore } from '../../workspace-templates/store';

export default defineEventHandler(async event => {
    setResponseHeader(event, 'Cache-Control', 'no-store');
    if (!templateHostEnabled(event)) return null;
    const session = await requireWorkspaceSession(event);
    const account = session.user!.id;
    const [pending] = await pendingSetups(event, account);
    if (!pending) return null;
    const [raw] = await templateStore(event).read([useKey(account, pending.id)]);
    const record = parseRecord<SetupRecord>(raw);
    return { slug: pending.slug, id: pending.id, account, target: record?.target ?? null, contentApplied: record?.contentApplied === true };
});
