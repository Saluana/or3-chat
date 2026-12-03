import { defineEventHandler, createError } from 'h3';
import { templateOwner } from '../../workspace-templates/access';
import { templateDb } from '../../workspace-templates/store';
import { requireCloudMutation } from '../../utils/security/cloud-mutation';
import { readLimitedJsonBody } from '../../utils/security/limited-json-body';
export default defineEventHandler(async (event) => {
    requireCloudMutation(event);
    const body = await readLimitedJsonBody<{ workspaceId?: string }>(event);
    if (!body?.workspaceId) throw createError({ statusCode: 400, statusMessage: 'Select the workspace.' });
    const { workspace, official } = await templateOwner(event, body.workspaceId);
    const db = templateDb();
    const result = db
        .prepare("DELETE FROM templates WHERE source=? AND (? OR json_extract(snapshot,'$.official')=0)")
        .run(workspace, Number(official));
    if (!result.changes && db.prepare('SELECT 1 FROM templates WHERE source=?').get(workspace))
        throw createError({
            statusCode: 403,
            statusMessage: 'Site admin access is required to change an official link.',
        });
    return { ok: true };
});
