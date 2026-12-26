import { defineEventHandler } from 'h3';
import { z } from 'zod';
import { requireCan } from '../../../../auth/can';
import { shopChange, shopPluginId } from '../../../../shop/route';
import { dismissRecommended } from '../../../../shop/templates';

const Body = z.object({ workspaceId: z.string().min(1) }).strict();

export default defineEventHandler(async (event) => {
    const { visitor } = await shopChange(event, Body);
    requireCan(visitor.session, 'plugins.manage', { kind: 'workspace', id: visitor.workspaceId });
    await dismissRecommended(event, visitor.workspaceId, shopPluginId(event));
    return { ok: true };
});
