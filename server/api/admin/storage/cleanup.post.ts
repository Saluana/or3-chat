import { parseAdminInput } from '../../../admin/input';
import { createError, defineEventHandler, readBody } from 'h3';
import { z } from 'zod';
import { requireSupportAdmin, requireTargetId } from '../../../admin/customers';
import { enforceGenericAdminRateLimit } from '../../../admin/auth/rate-limit';
import { STORAGE_BATCH_LIMIT } from '../../../utils/storage/retention-policy';
import { runStorageCleanupBatch } from '../../../utils/storage/reclamation';

const inputSchema = z.object({ workspaceId: z.string(), cursor: z.string().optional(), generationIds: z.array(z.string().regex(/^[A-Za-z0-9_.:@-]{1,200}$/)).min(1).max(STORAGE_BATCH_LIMIT) }).strict();
export default defineEventHandler(async event => {
    const actor = await requireSupportAdmin(event, { mutation: true });
    enforceGenericAdminRateLimit(event, 'storage-cleanup');
    const parsed = parseAdminInput(inputSchema, await readBody(event), 'Invalid cleanup request');
    if (new Set(parsed.generationIds).size !== parsed.generationIds.length) throw createError({ statusCode: 400, statusMessage: 'Duplicate generation' });
    const workspaceId = requireTargetId(parsed.workspaceId);
    const cursor = parsed.cursor === undefined ? undefined : requireTargetId(parsed.cursor);
    return runStorageCleanupBatch(actor, { workspaceId, cursor, generationIds: parsed.generationIds });
});
