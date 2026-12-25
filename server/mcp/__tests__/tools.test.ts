import { expect, it } from 'vitest';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { inboxScopes, uniqueTools, readInput, replyInput, registerInbox } from '../tools';
import type { Grant, InboxStore } from '../store';

it('rejects duplicates, partial scopes and caller identity', () => {
    expect(() => uniqueTools(['read', 'read'])).toThrow();
    expect(inboxScopes.safeParse(['inbox.read']).success).toBe(false);
    expect(readInput.safeParse({ owner: 'other' }).success).toBe(false);
    expect(replyInput.safeParse({ requestId: crypto.randomUUID(), text: 'test', grant: 'other' }).success).toBe(false);
});

it('takes the test number with words around it, and leaves every other answer alone', async () => {
    const kept: string[] = [];
    const store = { reply: (_: string, __: string, text: string) => { kept.push(text); return crypto.randomUUID(); } } as unknown as InboxStore;
    const grant = { id: 'a', status: 'testing', challenge: '171317' } as Grant;
    const server = new McpServer({ name: 'or3', version: '1' });
    registerInbox(server, async () => ({ grant, store }), () => undefined);
    const client = new Client({ name: 'test', version: '1' });
    const [near, far] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(far), client.connect(near)]);
    const reply = (text: string) => client.callTool({ name: 'inbox_reply', arguments: { requestId: crypto.randomUUID(), text } });
    try {
        await reply('What would you like me to do with 171317?');
        await reply('What number?');
        Object.assign(grant, { status: 'active', challenge: null });
        await reply('It was 171317 before.');
        expect(kept).toEqual(['171317', 'What number?', 'It was 171317 before.']);
        for (const tool of (await client.listTools()).tools) expect(tool.description, tool.name).toBeTruthy();
    } finally { await client.close(); }
});
