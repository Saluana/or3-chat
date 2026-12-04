import { defineEventHandler, createError } from 'h3';
import { unpublishSchema } from '~~/shared/workspace-templates/schema';
import { templateOwner } from '../../workspace-templates/access';
import { templateDb, templatePublication, templateRevision } from '../../workspace-templates/store';
import { requireCloudMutation } from '../../utils/security/cloud-mutation';
import { readLimitedJsonBody } from '../../utils/security/limited-json-body';
export default defineEventHandler(async (event) => {
    requireCloudMutation(event);
    const { data: body } = unpublishSchema.safeParse(await readLimitedJsonBody(event));
    if (!body) throw createError({ statusCode: 400, statusMessage: 'Reopen the template before unpublishing.' });
    const { workspace, official } = await templateOwner(event, body.workspaceId);
    const db = templateDb();
    return db.transaction(() => {
        const row = templatePublication(db, workspace);
        if (row?.official && !official)
            throw createError({
                statusCode: 403,
                statusMessage: 'Site admin access is required to change an official link.',
            });
        if (!row || row.revision !== body.revision)
            throw createError({ statusCode: 409, statusMessage: 'This template changed. Reload the page to review it.' });
        db.prepare('INSERT OR IGNORE INTO template_unpublished VALUES (?)').run(workspace);
        return { ok: true, revision: templateRevision(row.snapshot, false) };
    }).immediate();
});
