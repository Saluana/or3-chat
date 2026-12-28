import { recordCipher } from '../adapter';
import { expect, it, vi } from 'vitest';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { packQuestion, presentTurn, unpackQuestion } from '../attachments';
import { describeFile, openDownload, renewFile } from '../downloads';
import { registerInbox } from '../tools';
import type { Grant, InboxStore } from '../store';
import { sendCloudTurn, type CloudTurn } from '../../../shared/mcp/cloud-agents';
import { MAX_DOWNLOAD_BYTES } from '../../../shared/mcp/attachments';

const doc = { name: 'a.txt', mimeType: 'text/plain' as const, data: 'hello' };
const image = { name: 'picture.jpg', mimeType: 'image/jpeg' as const, data: '/9j/2Q==' };
it('bounds the request and rejects empty messages, unsupported types and mismatched media', () => {
    const accepts = (attachments?: unknown[]) =>
        sendCloudTurn.safeParse({ clientId: 'a', text: '', attachments }).success;
    expect(accepts([doc, image])).toBe(true);
    expect(accepts([{ ...doc, data: 'a'.repeat(MAX_DOWNLOAD_BYTES) }])).toBe(true);
    expect(accepts([{ ...doc, data: 'a'.repeat(MAX_DOWNLOAD_BYTES) }, image])).toBe(false);
    expect(accepts()).toBe(false);
    expect(accepts([doc, doc, doc, doc, image])).toBe(false);
    expect(accepts([{ ...doc, data: 'é'.repeat(MAX_DOWNLOAD_BYTES) }])).toBe(false);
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
    const data = 'a'.repeat(7999) + '🐦end';
    const text = packQuestion('Read', [{ ...doc, data }, image, { ...doc, data: 'x'.repeat(33000) }]);
    const { app, access } = fileFixture(text);
    const server = new McpServer({ name: 'or3', version: '1' });
    registerInbox(server, access, () => undefined, app);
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

function fileFixture(text = packQuestion('Read', [doc])) {
    const turn = { requestId: crypto.randomUUID(), clientId: 'client', state: 'fetched', text } as CloudTurn;
    const grant = { id: 'a', status: 'active', binding: 'binding', expires: Date.now() + 172800000 } as Grant;
    const rows = new Map<string, { payload: string; consumed: number | null; expires: number }>();
    const store: InboxStore = {
        read: () => turn,
        status: (id, client) => id === grant.id && client === turn.clientId ? turn : undefined,
        saveIssuer: row => rows.set(row.kind + row.id, { ...row, consumed: null }),
        removeIssuer: (kind, id) => rows.delete(kind + id),
        findIssuer(kind, id) {
            const row = rows.get(kind + id);
            return row && row.expires > Date.now() ? { ...row } : undefined;
        },
        consumeIssuer(kind, id) {
            const row = rows.get(kind + id);
            if (!row || row.consumed) throw Error('conflict');
            row.consumed = Date.now();
        },
    } satisfies Partial<InboxStore> as unknown as InboxStore;
    const app = { store, origin: 'https://test.invalid', cipher: recordCipher(Buffer.alloc(32), 'test') };
    const access = async () => ({ grant, store });
    const read = () => describeFile(app, grant, turn, doc, 0);
    const open = (url: string) => openDownload(app, url.split('/').pop()!, access);
    return { app, access, grant, turn, read, open };
}

it('renews only claimed links on pending reread and rejects missing, stopped or unrelated turns', async () => {
    const { app, grant, turn, read, open } = fileFixture();
    const first = read();
    expect(read()).toEqual(first);
    (await open(first.downloadUrl)).claim();
    const next = read();
    expect(next.downloadUrl).not.toBe(first.downloadUrl);
    expect(next.attachmentId).toBe(first.attachmentId);
    await expect(open(first.downloadUrl)).rejects.toThrow();
    expect(() => renewFile(app, { ...grant, id: 'b' }, next.attachmentId)).toThrow();
    turn.state = 'stopped';
    await expect(open(next.downloadUrl)).rejects.toThrow();
    expect(() => renewFile(app, grant, next.attachmentId)).toThrow();
    turn.state = 'replied';
    turn.text = 'No attachment';
    await expect(open(next.downloadUrl)).rejects.toThrow();
    expect(() => renewFile(app, grant, next.attachmentId)).toThrow();
});

it('expires at 24 hours and permits one validated resume only for a short interruption', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
        const { app, grant, read, open } = fileFixture();
        const initial = read();
        expect(Date.parse(initial.expiresAt)).toBe(Date.now() + 86400000);
        vi.setSystemTime(Date.now() + 86400000);
        await expect(open(initial.downloadUrl)).rejects.toThrow();
        const renewed = renewFile(app, grant, initial.attachmentId);
        const transfer = await open(renewed.downloadUrl);
        transfer.claim();
        transfer.interrupted('first');
        const retry = await open(renewed.downloadUrl);
        expect(() => retry.resume('wrong')).toThrow();
        retry.resume('first');
        expect(() => retry.resume('first')).toThrow();
        const another = await open(read().downloadUrl);
        another.claim();
        another.interrupted('second');
        vi.setSystemTime(Date.now() + 60001);
        expect(() => another.resume('second')).toThrow();
    } finally { vi.useRealTimers(); }
});
