import { expect, it } from 'vitest';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { packQuestion, presentTurn, unpackQuestion } from '../attachments';
import { registerInbox } from '../tools';
import type { Grant, InboxStore } from '../store';
import { sendCloudTurn, type CloudTurn } from '../../../shared/mcp/cloud-agents';
import { MAX_TEXT_BYTES } from '../../../shared/mcp/attachments';

const doc = { name: 'a.txt', mimeType: 'text/plain' as const, data: 'hello' };
const image = { name: 'picture.jpg', mimeType: 'image/jpeg' as const, data: '/9j/2Q==' };
it('bounds the request and rejects empty messages, unsupported types and mismatched media', () => {
    const accepts = (attachments?: unknown[]) =>
        sendCloudTurn.safeParse({ clientId: 'a', text: '', attachments }).success;
    expect(accepts([doc, image])).toBe(true);
    expect(accepts()).toBe(false);
    expect(accepts([doc, doc, doc, doc, image])).toBe(false);
    expect(accepts([{ ...doc, data: 'é'.repeat(MAX_TEXT_BYTES) }])).toBe(false);
    expect(accepts([{ ...doc, name: '../file' }])).toBe(false);
    expect(accepts([{ ...image, mimeType: 'image/svg+xml' }])).toBe(false);
    expect(accepts([{ ...image, data: 'AA==' }])).toBe(false);
});

it('preserves literal text, binds files to the stored question and keeps bytes out of history pages', () => {
    const packed = packQuestion('Look', [doc, image]);
    expect(unpackQuestion(packQuestion(packed))).toEqual({ text: packed });
    expect(packQuestion('Look', [image, doc])).not.toBe(packed);
    expect(packQuestion('Ordinary text')).toBe('Ordinary text');
    const view = presentTurn({ text: packed } as CloudTurn);
    expect(view.text).toBe('Look');
    expect(view.attachments?.map(a => a.name)).toEqual(['a.txt', 'picture.jpg']);
    expect(JSON.stringify(view)).not.toContain(image.data);
    expect(JSON.stringify(view)).not.toContain(doc.data);
});

it('returns all Unicode sections and native images in one repeatable read', async () => {
    const requestId = crypto.randomUUID();
    const data = 'a'.repeat(7999) + '🐦end';
    const text = packQuestion('Read', [{ ...doc, data }, image]);
    const store = { read: () => ({ requestId, text }) } as unknown as InboxStore;
    const server = new McpServer({ name: 'or3', version: '1' });
    registerInbox(server, async () => ({ grant: { id: 'a' } as Grant, store }), () => undefined);
    const client = new Client({ name: 'test', version: '1' });
    const [near, far] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(far), client.connect(near)]);
    const read = (args: Record<string, unknown>) => client.callTool({ name: 'inbox_read', arguments: args });
    try {
        const first = await read({});
        expect(first.content).toMatchObject([
            { type: 'text' },
            { type: 'text', text: JSON.stringify({ file: doc.name, part: 1, total: 2, content: data.slice(0, -3) }) },
            { type: 'text', text: JSON.stringify({ file: doc.name, part: 2, total: 2, content: 'end' }) },
            { type: 'image', data: image.data },
        ]);
        expect(await read({})).toEqual(first);
    } finally { await client.close(); }
});
