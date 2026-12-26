import { createError, defineEventHandler } from 'h3';
import { z } from 'zod';
import { sourceAddress, widgetSource } from '../../../shared/workspace-chat-home/source';
import { requireCan } from '../../auth/can';
import { setNoCacheHeaders } from '../../utils/headers';
import { enforceRateLimit } from '../../utils/rate-limit/enforce';
import { requireCloudMutation } from '../../utils/security/cloud-mutation';
import { readLimitedJsonBody } from '../../utils/security/limited-json-body';
import { checkSyncRateLimit, recordSyncRequest } from '../../utils/sync/rate-limiter';
import { readWorkspaceHome } from '../../workspaces/chat-home';
import { fetchWidgetRows, WidgetReadFailure } from '../../workspaces/widget-source';
import { requireWorkspaceSession } from './_helpers';

const request = z.strictObject({
    workspaceId: z.string(), userId: z.string(), id: z.uuid(), preview: z.boolean(), source: widgetSource, option: z.number().int().min(0).max(23).optional(),
});

// Only share public, published results within one workspace. The route still
// checks the current session, permissions and layout on every read, including hits.
type Entry = { expires: number; rows: ReturnType<typeof fetchWidgetRows> };
const published = new Map<string, Entry>();
// Keep raster payloads out of the much larger text cache.
const withImages = new Map<string, Entry>();
function publishedRows(workspaceId: string, source: z.infer<typeof widgetSource>) {
    const key = JSON.stringify([workspaceId, source]);
    const now = Date.now();
    const cache = source.imageHost ? withImages : published;
    const hit = cache.get(key);
    if (hit && hit.expires > now) return hit.rows;
    cache.delete(key);
    if (cache.size >= (source.imageHost ? 16 : 256)) cache.delete(cache.keys().next().value!);
    const rows = fetchWidgetRows(source);
    cache.set(key, { rows, expires: now + Math.min(5, source.refreshMinutes ?? 15) * 60_000 });
    rows.catch(() => {
        if (cache.get(key)?.rows === rows) cache.delete(key);
    });
    return rows;
}

export default defineEventHandler(async event => {
    setNoCacheHeaders(event);
    requireCloudMutation(event);
    const session = await requireWorkspaceSession(event);
    const input = request.safeParse(await readLimitedJsonBody(event, 16384));
    if (!input.success) throw createError({ statusCode: 400, statusMessage: 'Invalid widget source.' });
    const { workspaceId, userId, id, preview, source } = input.data;
    if (session.workspace?.id !== workspaceId || session.user?.id !== userId)
        throw createError({ statusCode: 409, statusMessage: 'Session changed.' });
    requireCan(session, 'workspace.read', { kind: 'workspace', id: workspaceId });
    enforceRateLimit(event, checkSyncRateLimit(userId, 'workspace:home:source'));
    recordSyncRequest(userId, 'workspace:home:source');
    const home = await readWorkspaceHome(event, session, workspaceId, { includeDesigns: false });
    // Only an owner can try an unpublished source. Members can refresh exactly
    // the published specification, including the projection of JSON fields.
    const allowed = preview ? home.canEdit && home.canUploadArtwork : home.layout?.rows.some(row =>
        row.cells.some(cell => cell.blocks.some(block => block.kind === 'generated' && block.id === id &&
            JSON.stringify(block.source) === JSON.stringify(source))));
    if (!allowed) throw createError({ statusCode: 403, statusMessage: 'Source unavailable.' });
    const url = sourceAddress(source, input.data.option);
    if (!url) throw createError({ statusCode: 400, statusMessage: 'Unknown widget option.' });
    const resolved = { ...source, url };
    try {
        return await (preview ? fetchWidgetRows(resolved) : publishedRows(workspaceId, resolved));
    } catch (error) {
        // Never forward third-party status text, response bodies or URLs.
        if (error instanceof WidgetReadFailure) throw createError({
            statusCode: 502, statusMessage: 'Source read failed.', data: { reason: error.reason },
        });
        throw createError({ statusCode: 502, statusMessage: 'Could not read this feed. Check its format and direct HTTPS address.' });
    }
});
