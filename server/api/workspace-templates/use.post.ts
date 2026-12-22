import { createError, defineEventHandler } from 'h3';
import { z } from 'zod';
import { templateSlug, templateTermsSchema } from '~~/shared/workspace-templates/schema';
import { requireTemplateHost } from '../../workspace-templates/access';
import { requireWorkspaceSession, resolveTargetWorkspaceSession, resolveWorkspaceStore } from '../workspaces/_helpers';
import { requireCan } from '../../auth/can';
import { eventForWorkspace, invalidateSharedSessionCacheForIdentity } from '../../auth/session';
import { parseRecord, published, templateStore } from '../../workspace-templates/store';
import { beginSetup, claimSetup, defaultSetupKey, pendingSetups, type AssignedDefault, requiredTemplatePluginIds, useKey, type SetupRecord } from '../../workspace-templates/setup';
import { enforceRateLimit } from '../../utils/rate-limit/enforce';
import { checkAndRecordSyncRateLimit } from '../../utils/sync/rate-limiter';
import { requireCloudMutation } from '../../utils/security/cloud-mutation';
import { readLimitedJsonBody } from '../../utils/security/limited-json-body';
import { applyTemplate } from '../../workspace-templates/apply';

const inputSchema = z.object({
    slug: templateSlug,
    requestId: z.string().uuid(),
    account: z.string().min(1).max(160),
    action: z.enum(['inspect', 'create']),
    terms: templateTermsSchema.optional(),
    deferPlugins: z.boolean().optional(),
    defaultWorkspaceId: z.string().min(1).max(1024).optional(),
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
    const user = session.user.id;
    const db = templateStore(event);
    // Resolve the storage key from the server-owned assignment, never from a
    // client-supplied user ID. A concurrent completion must not create a link copy.
    const { defaultWorkspaceId } = input.data;
    let recordUser = user;
    if (defaultWorkspaceId) {
        if (defaultWorkspaceId !== session.workspace.id || session.role !== 'owner')
            throw createError({ statusCode: 403 });
        const [raw] = await db.read([defaultSetupKey(defaultWorkspaceId)]);
        const assigned = parseRecord<AssignedDefault>(raw);
        if (!assigned) return { target: defaultWorkspaceId, requestId, warnings: [], pluginsPending: false };
        if (assigned.id !== requestId || assigned.slug !== slug) throw createError({ statusCode: 409 });
        recordUser = assigned.user;
    }
    const [requested] = await db.read([useKey(recordUser, requestId)]);
    const existing = parseRecord<SetupRecord>(requested);
    if (defaultWorkspaceId && (!existing?.siteDefault || existing.target !== defaultWorkspaceId))
        throw createError({ statusCode: 409 });
    if (existing && existing.slug !== slug)
        throw createError({ statusCode: 409, statusMessage: 'Reopen the link you started workspace setup from.' });
    const pending = existing ? null : (await pendingSetups(event, user)).find(item => item.slug === slug);
    let id = existing?.id ?? pending?.id;
    if (action === 'inspect') return { resume: !!pending || !!existing && !existing.complete, requestId: id ?? requestId };
    if (!id) {
        id = await beginSetup(event, user, slug, requestId, await published(event, slug, 'setup'), input.data.terms) ?? undefined;
        if (!id) throw createError({ statusCode: 409 });
    }
    const claim = await claimSetup(event, recordUser, id);
    try {
        const { record } = claim;
        let { snapshot } = claim;
        if (record.siteDefault && (record.target !== session.workspace.id || session.role !== 'owner'))
            throw createError({ statusCode: 403, statusMessage: 'Open the new workspace as its owner to finish setup.' });
        if (record.slug !== slug) throw createError({ statusCode: 409, statusMessage: 'Reopen the link you started workspace setup from.' });
        const store = resolveWorkspaceStore(event);
        const memberships = await store.listUserWorkspaces(user);
        let target = record.target;
        if (target && !record.complete && !memberships.some(m => m.id === target && m.role === 'owner')) {
            snapshot = await claim.restart();
            target = record.target;
        }
        if (!target) {
            if (!snapshot) throw createError({ statusCode: 500 });
            const marker = 'or3-template:' + id;
            target = memberships.find(m => m.role === 'owner' && m.description === marker)?.id ?? null;
            if (!target) {
                enforceRateLimit(event, checkAndRecordSyncRateLimit(user, 'workspace:create'));
                target = (await store.createWorkspace({ userId: user, name: snapshot.page.title, description: marker })).workspaceId;
            }
            await claim.save({ target });
        }
        const targetSession = await resolveTargetWorkspaceSession(session, store, target);
        if (targetSession.role !== 'owner') throw createError({ statusCode: 403 });
        if (record.complete) return { target, requestId: id, warnings: record.warnings ?? [], pluginsPending: false };
        if (!snapshot) throw createError({ statusCode: 500 });
        if (!record.prepared) {
            requireCan(targetSession, 'workspace.write', { kind: 'workspace', id: target });
            await store.updateWorkspace({ userId: user, workspaceId: target, name: snapshot.page.title, description: null });
            await claim.save({ prepared: true });
            if (targetSession.workspace?.name !== snapshot.page.title) {
                const config = useRuntimeConfig(event);
                invalidateSharedSessionCacheForIdentity({
                    provider: session.provider, providerUserId: session.providerUserId,
                    storeId: config.sync.provider || config.public.sync.provider,
                });
            }
        }
        const targetEvent = eventForWorkspace(event, targetSession);
        const hasRequiredPlugins = requiredTemplatePluginIds(snapshot.setup).length > 0;
        if (!record.contentApplied) {
            await applyTemplate(targetEvent, targetSession, { ...record, snapshot }, { phase: 'content' });
            await claim.save({ contentApplied: true });
        }
        if (input.data.deferPlugins && hasRequiredPlugins)
            return { target, requestId: id, warnings: [], pluginsPending: true };

        const warnings = hasRequiredPlugins
            ? await applyTemplate(targetEvent, targetSession, { ...record, snapshot }, { phase: 'plugins' })
            : [];
        await claim.finish(warnings);
        return { target, requestId: id, warnings, pluginsPending: false };
    } finally { await claim.release(); }
});
