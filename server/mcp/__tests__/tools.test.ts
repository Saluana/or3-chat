import { unpackReply } from '../reply-files';
import { recordCipher } from '../adapter';
import { IncomingMessage, ServerResponse } from 'node:http';
import { Socket } from 'node:net';
import { hasWorker, notifyWorker, waitForFollowup } from '../muse-followup';
import { expect, it, vi } from 'vitest';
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
    registerInbox(server, async () => ({ grant, store }), () => undefined,
        { store, origin: 'https://test.invalid', cipher: recordCipher(Buffer.alloc(32), 'test') });
    const client = new Client({ name: 'test', version: '1' });
    const [near, far] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(far), client.connect(near)]);
    const reply = (text: string) => client.callTool({ name: 'inbox_reply', arguments: { requestId: crypto.randomUUID(), text } });
    try {
        await reply('What would you like me to do with 171317?');
        await reply('What number?');
        const file = () => client.callTool({ name: 'inbox_reply', arguments: {
            requestId: crypto.randomUUID(), text: '', attachments: [{ name: 'hello.txt', text: 'Hello' }],
        } });
        expect((await file()).isError).toBe(true);
        Object.assign(grant, { status: 'active', challenge: null });
        await reply('It was 171317 before.');
        expect(kept).toEqual(['171317', 'What number?', 'It was 171317 before.']);
        expect((await reply('')).isError).toBe(true);
        expect((await file()).isError).toBeFalsy();
        expect(unpackReply(kept[3]!)).toEqual({ text: '', files: [
            { name: 'hello.txt', mimeType: 'text/plain', dataBase64: 'SGVsbG8=' },
        ] });
        for (const tool of (await client.listTools()).tools) expect(tool.description, tool.name).toBeTruthy();
    } finally { await client.close(); }
});

it('stores the reply before waiting, then delivers only a newly authenticated follow-up', async () => {
    const res = new ServerResponse(new IncomingMessage(new Socket()));
    const grant = { id: 'm', binding: 'muse:1', status: 'active' } as Grant;
    const receipt = crypto.randomUUID();
    let queued: string | undefined;
    let enabled = true;
    let fresh = true;
    const save = vi.fn(async (_id: string, _request: string, _answer: string) => ({ receipt, fresh }));
    const store = {
        replyOnce: save,
        findIssuer: async () => enabled ? { payload: JSON.stringify({ channel: 'one' }) } : undefined,
        queuedMuse: async () => queued,
        read: vi.fn(() => ({ requestId: queued, text: 'follow up' })),
        claimMuse: vi.fn(async () => undefined),
    } as unknown as InboxStore;
    const access = vi.fn(async () => ({ grant, store }));
    const server = new McpServer({ name: 'or3', version: '1' });
    registerInbox(server, access, () => undefined,
        { store, origin: 'https://test.invalid', cipher: recordCipher(Buffer.alloc(32), 'test') }, res);
    const client = new Client({ name: 'test', version: '1' });
    const [near, far] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(far), client.connect(near)]);
    const reply = () => client.callTool({ name: 'inbox_reply',
        arguments: { requestId: crypto.randomUUID(), text: 'hi', waitForNext: true,
            attachments: [{ name: 'demo.webm', dataBase64: 'AQID' }] } });
    try {
        const pickup = await client.callTool({ name: 'inbox_read', arguments: {} });
        expect(pickup.structuredContent).toEqual({ items: [] });
        expect(store.claimMuse).toHaveBeenCalledWith('m');
        expect(store.read).not.toHaveBeenCalled();
        const pending = reply();
        await vi.waitFor(() => expect(hasWorker('m')).toBe(true));
        expect(unpackReply(save.mock.calls[0]![2])).toEqual({ text: 'hi', files: [
            { name: 'demo.webm', mimeType: 'video/webm', dataBase64: 'AQID' },
        ] });
        queued = crypto.randomUUID();
        notifyWorker('m');
        expect((await pending).structuredContent).toEqual({ replyId: receipt, next: { requestId: queued, text: 'follow up' } });
        expect(access).toHaveBeenCalledTimes(3);
        expect(hasWorker('m')).toBe(false);
        expect(store.read).toHaveBeenCalledWith('m', true);
        fresh = false;
        expect((await reply()).structuredContent).toEqual({ replyId: receipt });
        fresh = true;
        queued = undefined;
        const stopped = reply();
        await vi.waitFor(() => expect(hasWorker('m')).toBe(true));
        enabled = false;
        queued = crypto.randomUUID();
        notifyWorker('m');
        expect((await stopped).structuredContent).toEqual({ replyId: receipt });
        expect(store.read).toHaveBeenCalledTimes(1);
    } finally { await client.close(); }
});

it('releases idle and disconnected workers and rechecks authorization before a queued read', async () => {
    vi.useFakeTimers();
    try {
        const res = new ServerResponse(new IncomingMessage(new Socket()));
        const grant = { id: 'idle', binding: 'muse:2', status: 'active' } as Grant;
        const read = vi.fn();
        let queued = false;
        const store = {
            findIssuer: () => ({ payload: JSON.stringify({ channel: 'two' }) }),
            queuedMuse: () => queued ? 'pending' : undefined,
        } as unknown as InboxStore;
        const access = vi.fn(async () => { throw Error('denied'); });
        const wait = () => waitForFollowup(store, grant, res, access, read);
        const idle = wait();
        expect(hasWorker(grant.id)).toBe(true);
        await vi.advanceTimersByTimeAsync(22_000);
        await idle;
        expect(hasWorker(grant.id)).toBe(false);
        const disconnected = wait();
        res.emit('close');
        await disconnected;
        expect(hasWorker(grant.id)).toBe(false);
        expect(access).not.toHaveBeenCalled();
        queued = true;
        await expect(wait()).rejects.toThrow('denied');
        expect(read).not.toHaveBeenCalled();
        expect(hasWorker(grant.id)).toBe(false);
        expect(vi.getTimerCount()).toBe(0);
    } finally { vi.useRealTimers(); }
});

it('leaves the next message queued when the reply socket closes during authorization', async () => {
    const res = new ServerResponse(new IncomingMessage(new Socket()));
    const grant = { id: 'lost', binding: 'muse:3', status: 'active' } as Grant;
    const store = {
        findIssuer: () => ({ payload: JSON.stringify({ channel: 'three' }) }),
        queuedMuse: () => 'pending',
    } as unknown as InboxStore;
    const read = vi.fn();
    const access = vi.fn(async () => {
        res.emit('close');
        return { grant, store };
    });
    await waitForFollowup(store, grant, res, access, read);
    expect(access).toHaveBeenCalledOnce();
    expect(read).not.toHaveBeenCalled();
    expect(hasWorker(grant.id)).toBe(false);
    expect(res.listenerCount('close')).toBe(0);
});
