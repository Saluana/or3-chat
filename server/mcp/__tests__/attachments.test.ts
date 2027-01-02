import { recordCipher } from '../adapter';
import { expect, it, vi } from 'vitest';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { packQuestion, presentTurn, unpackQuestion } from '../attachments';
import { describeFile, openDownload, renewFile } from '../downloads';
import { packReply, unpackReply } from '../reply-files';
import { registerInbox, replyInput } from '../tools';
import type { Grant, InboxStore } from '../store';
import { sendCloudTurn, type CloudTurn } from '../../../shared/mcp/cloud-agents';
import { MAX_DOWNLOAD_BYTES, MAX_REPLY_BYTES } from '../../../shared/mcp/attachments';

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

it('checks reply content and filenames before committing any part of an answer', () => {
    const check = (...attachments: unknown[]) =>
        replyInput.safeParse({ requestId: crypto.randomUUID(), text: '', attachments }).success;
    const file = { name: 'data.bin', dataBase64: 'AQID' };
    expect(check(file, { name: 'sample.txt', text: 'Hello' })).toBe(true);
    expect(check(file, file, file, file, file)).toBe(false);
    expect(check({ name: 'data.bin' })).toBe(false);
    expect(check({ ...file, text: 'two sources' })).toBe(false);
    expect(check({ ...file, dataBase64: 'xxxx!!' })).toBe(false);
    expect(check({ ...file, url: 'https://example.org' })).toBe(false);
    for (const name of ['../unsafe', 'a\\b', 'report\u202Etxt', 'CON.zip', '..'])
        expect(check({ ...file, name })).toBe(false);
    const full = { name: 'full.txt', text: 'é'.repeat(MAX_REPLY_BYTES / 2) };
    expect(check(full)).toBe(true);
    expect(check(full, file)).toBe(false);
    const packed = packReply('', [file]);
    expect(unpackReply(packReply(packed))).toEqual({ text: packed });
    expect(unpackReply(packed).files?.[0]).toEqual({ ...file, mimeType: 'application/octet-stream' });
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
        saveIssuer: row => { rows.set(row.kind + row.id, { ...row, consumed: null }); },
        removeIssuer: (kind, id) => { rows.delete(kind + id); },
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
    const first = await read();
    expect(await read()).toEqual(first);
    await (await open(first.downloadUrl)).claim();
    const next = await read();
    expect(next.downloadUrl).not.toBe(first.downloadUrl);
    expect(next.attachmentId).toBe(first.attachmentId);
    await expect(open(first.downloadUrl)).rejects.toThrow();
    await expect(renewFile(app, { ...grant, id: 'b' }, next.attachmentId)).rejects.toThrow();
    turn.state = 'stopped';
    await expect(open(next.downloadUrl)).rejects.toThrow();
    await expect(renewFile(app, grant, next.attachmentId)).rejects.toThrow();
    turn.state = 'replied';
    turn.text = 'No attachment';
    await expect(open(next.downloadUrl)).rejects.toThrow();
    await expect(renewFile(app, grant, next.attachmentId)).rejects.toThrow();
});

it('expires at 24 hours and permits one validated resume only for a short interruption', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
        const { app, grant, read, open } = fileFixture();
        const initial = await read();
        expect(Date.parse(initial.expiresAt)).toBe(Date.now() + 86400000);
        vi.setSystemTime(Date.now() + 86400000);
        await expect(open(initial.downloadUrl)).rejects.toThrow();
        const renewed = await renewFile(app, grant, initial.attachmentId);
        const transfer = await open(renewed.downloadUrl);
        await transfer.claim();
        await transfer.interrupted('first');
        const retry = await open(renewed.downloadUrl);
        await expect(retry.resume('wrong')).rejects.toThrow();
        await retry.resume('first');
        await expect(retry.resume('first')).rejects.toThrow();
        const another = await open((await read()).downloadUrl);
        await another.claim();
        await another.interrupted('second');
        vi.setSystemTime(Date.now() + 60001);
        await expect(another.resume('second')).rejects.toThrow();
    } finally { vi.useRealTimers(); }
});

it('returns one current ticket to concurrent readers of an asynchronous store', async () => {
    const { app, read, open } = fileFixture();
    const { store } = app;
    const find = store.findIssuer;
    store.findIssuer = async (...args) => find(...args);
    store.compareIssuer = async (expected, next) => {
        const row = find(next.kind, next.id);
        if (row instanceof Promise || (row?.payload ?? null) !== expected) return false;
        await store.saveIssuer(next);
        return true;
    };
    const [first, second] = await Promise.all([read(), read()]);
    expect(first).toEqual(second);
    const claims = await Promise.all([open(first.downloadUrl), open(second.downloadUrl)]);
    const results = await Promise.allSettled(claims.map(transfer => transfer.claim()));
    expect(results.filter(result => result.status === 'fulfilled')).toHaveLength(1);
});
