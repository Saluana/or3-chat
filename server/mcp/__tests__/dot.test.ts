// @vitest-environment node
import { randomBytes } from 'node:crypto';
import { Readable } from 'node:stream';
import { expect, it, vi } from 'vitest';
import { z } from 'zod';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { recordCipher } from '../adapter';
import { deliverDot, registerDot, subscription } from '../dot';
import type { Grant, InboxStore, IssuerRecord } from '../store';

const http = vi.hoisted(() => vi.fn());
vi.mock('undici', () => ({ request: http, Agent: class { destroy() {} } }));
it('checks the callback, protects subscription secrets, rotates signatures and expires delivery', async () => {
    const grant = { id: 'a', binding: 'b', owner: 'alice', expires: Date.now() + 600000 } as Grant;
    let row: IssuerRecord | undefined;
    const store = {
        findIssuer: () => row && row.expires > Date.now() ? row : undefined, saveIssuer: (next: IssuerRecord) => { row = next; },
        removeIssuer: () => { row = undefined; }, routine: vi.fn(), reserveRoutine: vi.fn(),
        page: () => ({ turns: [{ requestId: 'one', text: 'private', createdAt: 10000 }] }),
    } as unknown as InboxStore;
    const key = randomBytes(32);
    const cipher = () => recordCipher(key, 'https://or3.example');
    const app = { store, cipher: cipher() };
    const server = new McpServer({ name: 'or3', version: '1' });
    registerDot(server, app, async () => ({ grant }));
    const client = new Client({ name: 'dot', version: '1' });
    const [near, far] = InMemoryTransport.createLinkedPair();
    const send = vi.spyOn(far, 'send');
    const url = 'https://1.1.1.1/events';
    const secret = () => 'whsec_' + randomBytes(32).toString('base64');
    const first = secret();
    const watch = (address = url, signingKey = first) => client.request({ method: 'events/subscribe',
        params: { name: 'inbox.message', delivery: { mode: 'webhook', url: address, secret: signingKey }, ttlMs: 90000 },
    }, z.object({ id: z.string() }));
    let echo = false;
    let status = 200;
    http.mockImplementation((_: URL, options: { body: string }) => ({
        statusCode: status,
        body: Object.assign(Readable.from([JSON.stringify({ challenge: echo
            ? (JSON.parse(options.body) as { challenge: string }).challenge : 'wrong' })]), { dump: vi.fn() }),
    }));
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
        await Promise.all([server.connect(far), client.connect(near)]);
        expect(send.mock.calls[0]?.[0]).toMatchObject({ result: { capabilities: { events: {} } } });
        await expect(watch('https://127.0.0.1/private')).rejects.toMatchObject({ code: -32015 });
        await expect(watch(url, 'whsec_AA==')).rejects.toThrow();
        expect(http).not.toHaveBeenCalled();
        await expect(watch()).rejects.toMatchObject({ code: -32015 });
        expect(row).toBeUndefined();
        echo = true;
        const original = await watch();
        vi.setSystemTime(Date.now() + 10_000);
        expect(await watch()).toEqual(original);
        expect((await subscription(app, grant))?.renewed).toBe(Date.now());
        expect(http).toHaveBeenCalledTimes(2);
        expect(JSON.stringify(row)).not.toContain(first);
        expect(JSON.stringify(row)).not.toContain(url);
        expect((await subscription({ store, cipher: cipher() }, grant))?.id).toBe(original.id);
        await expect(watch(url + '2')).rejects.toThrow();
        expect(await watch(url, secret())).toEqual(original);
        const deliver = () => deliverDot(app, grant, 'one', async () => {});
        status = 503;
        expect(await deliver()).toBe('failed');
        const last = () => http.mock.lastCall?.[1] as { headers: Record<string, string>; body: string };
        expect(last().headers['webhook-signature']?.split(' ')).toHaveLength(2);
        expect(last().body).not.toContain('private');
        vi.setSystemTime(Date.now() + 61000);
        status = 413;
        expect(await deliver()).toBe('uncertain');
        expect(last().headers['webhook-signature']?.split(' ')).toHaveLength(1);
        vi.setSystemTime(Date.now() + 30000);
        expect(await subscription(app, grant)).toBeUndefined();
        http.mockClear();
        expect(await deliver()).toBe('deferred');
        expect(http).not.toHaveBeenCalled();
        status = 200;
        await watch();
        http.mockClear();
        expect(await deliverDot(app, grant, 'one', async () => { row = undefined; })).toBe('deferred');
        expect(http).not.toHaveBeenCalled();
        await watch();
        http.mockRejectedValueOnce(Error('lost response'));
        expect(await deliver()).toBe('uncertain');
        status = 410;
        expect(await deliver()).toBe('uncertain');
        expect(row).toBeUndefined();
    } finally {
        vi.useRealTimers();
        await client.close();
        await server.close();
    }
});
