import { defineEventHandler } from 'h3';
import { z } from 'zod';
import { shopChange, shopPluginId } from '../../../../shop/route';
import { getPlugin, savePluginClaim } from '../../../../shop/service';

const Body = z.object({
    workspaceId: z.string().min(1),
    offerRevision: z.number().int().min(1),
    requestId: z.uuid(),
    claimOnly: z.boolean().optional(),
}).strict();

export default defineEventHandler(async (event) => {
    const { visitor, body } = await shopChange(event, Body);
    const acquire = body.claimOnly ? savePluginClaim : getPlugin;
    return acquire(event, visitor, shopPluginId(event), { offerRevision: body.offerRevision, requestId: body.requestId });
});
