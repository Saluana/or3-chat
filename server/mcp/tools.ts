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
const READ = 'Get the message that the person you work for wrote to you in OR3, with its request ID. There is at most one, and none ' +
    'when nothing is waiting. A message that is only a six-digit number is OR3 testing the connection: reply with that number.';
const REPLY = 'Send your answer to the message from inbox_read, with the same request ID. The person sees it in OR3 as you wrote it, ' +
    'and Markdown works. Each message takes one answer.';
/** Models often add words to a bare number. The number shows that the message arrived and an answer came back. */
const testAnswer = ({ status, challenge }: Grant, text: string) =>
    status === 'testing' && challenge && text.includes(challenge) ? challenge : text;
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
    server.registerTool(names[0]!, { description: READ, inputSchema: readInput, outputSchema: readResult },
        () => run('inbox_read', (store, grant) => {
            const turn = store.read(grant.id);
            return readResult.parse({ items: turn ? [{ requestId: turn.requestId, text: turn.text }] : [] });
        }));
    server.registerTool(names[1]!, { description: REPLY, inputSchema: replyInput, outputSchema: replyResult },
        ({ requestId, text }) => run('inbox_reply', (store, grant) => replyResult.parse({
            replyId: store.reply(grant.id, requestId, testAnswer(grant, text)),
        })));
}
