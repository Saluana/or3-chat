import { z } from 'zod';
import { toolGrant, type ToolGrant } from '../../shared/mcp/agent-tools';
import type { Grant, InboxStore } from './store';

export const grantList = z.array(toolGrant);
export const toolSearch = z.strictObject({
    query: z.string().trim().max(160).optional(),
    name: z.string().min(1).max(256).optional(),
    offset: z.number().int().min(0).max(10000).optional(),
});

export async function permissions(store: InboxStore, grant: Grant): Promise<ToolGrant[]> {
    if (grant.status !== 'active' || !store.agentTools) return [];
    return store.agentTools(grant.id, null, grants => ({ value: grantList.parse(JSON.parse(grants)) }));
}

export function discover(grants: ToolGrant[], { query, name, offset = 0 }: z.infer<typeof toolSearch>) {
    const terms = query?.toLowerCase().split(/\s+/).filter(Boolean) ?? [];
    const matches = grants.filter(({ spec }) => {
        if (name) return spec.name === name;
        const index = [spec.name, spec.plugin, spec.description].join(' ').toLowerCase();
        return terms.every(term => index.includes(term));
    }).sort((a, b) => a.spec.name.localeCompare(b.spec.name));
    const page = matches.slice(offset, offset + 8);
    // A precise search can skip a second trip for help.
    const full = !!name || (!!terms.length && matches.length === 1);
    return {
        tools: page.map(({ spec, mode }) => ({
            name: spec.name, approval: mode,
            description: full ? spec.description : spec.description.slice(0, 120),
            ...(full && { inputSchema: spec.parameters }),
        })),
        ...(matches.length > offset + page.length && { nextOffset: offset + page.length }),
    };
}
