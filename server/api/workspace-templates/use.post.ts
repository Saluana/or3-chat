import { createError, defineEventHandler } from 'h3';
import { z } from 'zod';
import { templateSlug } from '~~/shared/workspace-templates/schema';
import { requireTemplateHost } from '../../workspace-templates/access';
import { requireWorkspaceSession, resolveTargetWorkspaceSession, resolveWorkspaceStore } from '../workspaces/_helpers';
import { requireCan } from '../../auth/can';
import { invalidateSharedSessionCacheForIdentity } from '../../auth/session';
import {
    freezeSetup,
    published,
    templateDb,
    useRecord,
    type Snapshot,
} from '../../workspace-templates/store';
import { requireCloudMutation } from '../../utils/security/cloud-mutation';
import { readLimitedJsonBody } from '../../utils/security/limited-json-body';
import { applyTemplate } from '../../workspace-templates/apply';

const inputSchema = z.object({
    slug: templateSlug,
    requestId: z.string().uuid(),
    account: z.string().min(1).max(160),
    action: z.enum(['inspect', 'create', 'apply']),
});

export default defineEventHandler(async (event) => {
    requireTemplateHost(event);
    requireCloudMutation(event);
    const session = await requireWorkspaceSession(event);
    const input = inputSchema.safeParse(await readLimitedJsonBody(event));
    if (!input.success || !session.user || !session.workspace || !session.providerUserId)
        throw createError({ statusCode: 400, statusMessage: 'Refresh the template page and select Use this workspace again.' });
    if (input.data.account !== session.user.id)
        throw createError({ statusCode: 409, statusMessage: 'Your account changed. Reopen the template.' });
    const { slug, requestId, action } = input.data;
    const db = templateDb(),
        subject = session.providerUserId;
    const registration = db.prepare('SELECT use_id FROM template_signups WHERE subject=?').get(subject) as
        { use_id: string } | undefined;
    const first = registration && useRecord(registration.use_id, subject);
    const newSignup = !!first && !first.complete && (JSON.parse(first.snapshot) as Snapshot).slug === slug;
    const id = newSignup ? first!.id : requestId;
    if (action === 'inspect') return { newSignup };
    const lease = Date.now() + 300_000;
    if (
        !db
            .prepare(
                'INSERT INTO template_claims VALUES (?,?) ON CONFLICT(id) DO UPDATE SET expires=excluded.expires WHERE template_claims.expires<?',
            )
            .run(id, lease, Date.now()).changes
    )
        throw createError({
            statusCode: 409,
            statusMessage: 'Wait a moment, then select Create workspace again to resume setup.',
            data: { code: 'TEMPLATE_SETUP_BUSY' },
        });

    try {
        let use = useRecord(id, subject);
        if (use && (JSON.parse(use.snapshot) as Snapshot).slug !== slug)
            throw createError({ statusCode: 409, statusMessage: 'Reopen the link you started workspace setup from.' });
        if (action === 'apply') {
            if (!use?.target || use.target !== session.workspace.id || session.role !== 'owner')
                throw createError({ statusCode: 403, statusMessage: 'Reopen the template and select Use this workspace again.' });
            return { warnings: await applyTemplate(event, session, use) };
        }
        if (!use) {
            const snapshot = await published(event, slug);
            if (
                !db
                    .prepare('INSERT OR IGNORE INTO template_uses(id,user,snapshot,created) VALUES (?,?,?,?)')
                    .run(id, subject, freezeSetup(snapshot), Date.now()).changes
            )
                throw createError({ statusCode: 409 });
            use = useRecord(id, subject)!;
        }
        const store = resolveWorkspaceStore(event);
        let target = use.target;
        if (!target) {
            if (newSignup)
                throw createError({
                    statusCode: 409,
                    statusMessage: 'Wait a moment, then select Use this workspace again to finish setting up your first workspace.',
                    data: { code: 'TEMPLATE_FIRST_WORKSPACE_PENDING' },
                });
            const snapshot: Snapshot = JSON.parse(use.snapshot);
            // A private random marker lets a retry find a workspace created just before an interruption.
            const marker = 'or3-template:' + id;
            const memberships = await store.listUserWorkspaces(session.user.id);
            target = memberships.find((m) => m.role === 'owner' && m.description === marker)?.id ??
                  (
                      await store.createWorkspace({
                          userId: session.user.id,
                          name: snapshot.page.title,
                          description: marker,
                      })
                  ).workspaceId;

            db.prepare('UPDATE template_uses SET target=? WHERE id=?').run(target, id);
        }
        if (!use.complete) {
            const targetSession = await resolveTargetWorkspaceSession(session, store, target);
            if (targetSession.role !== 'owner') throw createError({ statusCode: 403 });
            requireCan(targetSession, 'workspace.write', { kind: 'workspace', id: target });
            const snapshot: Snapshot = JSON.parse(use.snapshot);
            await store.updateWorkspace({
                userId: session.user.id,
                workspaceId: target,
                name: snapshot.page.title,
                description: null,
            });
            if (targetSession.workspace?.name !== snapshot.page.title) {
                invalidateSharedSessionCacheForIdentity({
                    provider: session.provider,
                    providerUserId: subject,
                    storeId: 'sqlite',
                });
            }
        }
        return { target, requestId: id };
    } finally {
        db.prepare('DELETE FROM template_claims WHERE id=? AND expires=?').run(id, lease);
    }
});
