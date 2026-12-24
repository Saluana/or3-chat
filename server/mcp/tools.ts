import { z } from 'zod';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { isCloudText } from '../../shared/mcp/cloud-agents';
import type { Grant, InboxStore } from './store';

export const inboxScopes = z.tuple([z.literal('inbox.read'), z.literal('inbox.reply')]);
export const readInput = z.strictObject({});
export const replyInput = z.strictObject({ requestId: z.uuid(), text: z.string().refine(isCloudText) });
export const readResult = z.strictObject({ items: z.array(replyInput).max(1) });
export const replyResult = z.strictObject({ replyId: z.uuid() });
export function uniqueTools(names: string[]) {
    if (new Set(names).size !== names.length) throw Error('Duplicate MCP tool');
    return names;
}
const names = uniqueTools(['inbox_read', 'inbox_reply']);
type Access = () => Promise<{ grant: Grant; store: InboxStore }>;
export function registerInbox(server: McpServer, access: Access,
    audit: (operation: string, outcome: string, grant?: string) => void) {
    async function run(operation: string, action: (store: InboxStore, grant: Grant) => Record<string, unknown>) {
        let id: string | undefined;
        try {
            const { store, grant } = await access();
            id = grant.id;
            const result = action(store, grant);
            audit(operation, 'ok', id);
            return { content: [{ type: 'text' as const, text: JSON.stringify(result) }], structuredContent: result };
        } catch {
            audit(operation, 'denied', id);
            return { isError: true, content: [{ type: 'text' as const, text: 'Request refused' }] };
        }
    }
    server.registerTool(names[0]!, { inputSchema: readInput, outputSchema: readResult },
        () => run('inbox_read', (store, grant) => {
            const turn = store.read(grant.id);
            return readResult.parse({ items: turn ? [{ requestId: turn.requestId, text: turn.text }] : [] });
        }));
    server.registerTool(names[1]!, { inputSchema: replyInput, outputSchema: replyResult },
        ({ requestId, text }) => run('inbox_reply', (store, grant) => replyResult.parse({ replyId: store.reply(grant.id, requestId, text) })));
}
