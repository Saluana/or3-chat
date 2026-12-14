import type { H3Event } from 'h3';
import type { SessionContext } from '~~/shared/hooks/hook-domain-types';
import { eventForWorkspace } from '../auth/session';
import { applyTemplate } from './apply';
import { claimSetup, defaultSetupKey, type AssignedDefault } from './setup';
import { parseRecord, templateStore } from './store';

/** Finish copying content before the new workspace's first appearance, model and sync reads.
 * The owner session has been independently verified for the destination. The normal
 * first-open flow handles plugins and can retry this step after an interruption. */
export async function prepareDefaultOnActivation(event: H3Event, session: SessionContext) {
    const target = session.workspace?.id;
    const user = session.user?.id;
    if (!target || !user || session.role !== 'owner') return;
    const [raw] = await templateStore(event).read([defaultSetupKey(target)]);
    const pending = parseRecord<AssignedDefault>(raw);
    if (!pending) return;
    const claim = await claimSetup(event, pending.user, pending.id);
    try {
        const { record, snapshot } = claim;
        if (!snapshot || !record.siteDefault || record.target !== target || record.user !== pending.user ||
            record.complete || record.contentApplied) return;
        await applyTemplate(eventForWorkspace(event, session), session, { ...record, snapshot }, { phase: 'content' });
        await claim.save({ contentApplied: true });
    } finally {
        await claim.release();
    }
}
