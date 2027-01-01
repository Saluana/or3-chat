/**
 * Request bodies over a real Node socket. Regressions caught: a refusal made
 * part-way through an upload hanging the connection or being received for ever,
 * and a stalled or abandoned upload keeping its share of the body budget. The
 * sibling suite replaces h3 and feeds plain iterables, so it cannot see either.
 */
import { Agent, createServer, request, type ClientRequest, type IncomingMessage } from 'node:http';
import type { AddressInfo, Socket } from 'node:net';
import { createApp, eventHandler, toNodeListener } from 'h3';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createBodyBudget, readLimitedJsonBody, REFUSED_UPLOAD_LINGER_MS } from '../limited-json-body';

const LIMIT = 256 * 1024;
const budget = createBodyBudget(300 * 1024);
/** Bytes accepted by the server across all requests, so a test can wait for an upload to arrive. */
let accepted = 0;

const app = createApp();
app.use(eventHandler(async (event) => {
    const claim = budget.claim(event, 'client');
    try {
        await readLimitedJsonBody(event, LIMIT, {
            onBytes: (bytes) => { claim.add(bytes); accepted += bytes; },
            deadline: { idleMs: 300, totalMs: 5_000 },
        });
        return { ok: true };
    } finally {
        claim.release();
    }
}));
const server = createServer(toNodeListener(app));
let port = 0;

beforeAll(async () => {
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    port = (server.address() as AddressInfo).port;
});
afterAll(() => {
    server.closeAllConnections();
    server.close();
});

/** A chunked POST whose body the test writes by hand. */
function upload(agent?: Agent): { req: ClientRequest; response: Promise<{ status: number; headers: IncomingMessage['headers'] }> } {
    const req = request({ host: '127.0.0.1', port, method: 'POST', agent });
    const response = new Promise<{ status: number; headers: IncomingMessage['headers'] }>((resolve, reject) => {
        req.on('response', (res) => {
            res.resume();
            resolve({ status: res.statusCode!, headers: res.headers });
        });
        req.on('error', reject);
    });
    return { req, response };
}
/** A complete JSON body of about `bytes` bytes. */
const json = (bytes: number) => JSON.stringify({ filler: 'a'.repeat(bytes) });
async function send(body: string, agent?: Agent) {
    const { req, response } = upload(agent);
    req.write(body);
    req.end();
    return response;
}

describe('request body refusals over a real socket', () => {
    it('answers an oversized chunked upload with 413 and keeps the connection usable', async () => {
        const agent = new Agent({ keepAlive: true, maxSockets: 1 });
        try {
            const { req, response } = upload(agent);
            req.write('a'.repeat(LIMIT + 1));
            await expect(response).resolves.toMatchObject({ status: 413 });
            // The client finishes sending; the server must have discarded it, not stalled.
            for (let i = 0; i < 8; i++) req.write('a'.repeat(LIMIT));
            req.end();
            await expect(send(json(16), agent)).resolves.toMatchObject({ status: 200 });
        } finally { agent.destroy(); }
    });

    describe('after the refusal', () => {
        const sockets: Socket[] = [];
        const track = (socket: Socket) => sockets.push(socket);
        let agent: Agent;
        beforeEach(() => {
            vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
            sockets.length = 0;
            server.on('connection', track);
            agent = new Agent({ keepAlive: true, maxSockets: 1 });
        });
        afterEach(() => {
            server.off('connection', track);
            agent.destroy();
            vi.useRealTimers();
        });

        it.each([['oversized', LIMIT + 1, 413], ['stalled', 1024, 408]])('hangs up on an %s upload that never ends', async (_label, bytes, status) => {
            const { req, response } = upload(agent);
            let answered = 0;
            response.then((reply) => { answered = reply.status; }, () => undefined);
            req.write('a'.repeat(bytes));
            await vi.waitFor(() => expect(answered).toBe(status));
            expect(sockets[0]!.destroyed).toBe(false);
            await vi.advanceTimersByTimeAsync(REFUSED_UPLOAD_LINGER_MS);
            await vi.waitFor(() => expect(sockets[0]!.destroyed).toBe(true));
        });

        it('keeps the connection once the client has finished sending', async () => {
            await expect(send('a'.repeat(LIMIT + 1), agent)).resolves.toMatchObject({ status: 413 });
            await expect(send(json(16), agent)).resolves.toMatchObject({ status: 200 });
            await vi.advanceTimersByTimeAsync(REFUSED_UPLOAD_LINGER_MS);
            await expect(send(json(16), agent)).resolves.toMatchObject({ status: 200 });
            expect(sockets).toHaveLength(1);
        });
    });

    it('refuses uploads over the shared budget and frees it when a client disconnects', async () => {
        accepted = 0;
        const held = upload();
        held.response.catch(() => undefined);
        held.req.write('a'.repeat(200 * 1024));
        await vi.waitFor(() => expect(accepted).toBe(200 * 1024));

        const refused = await send(json(150 * 1024));
        expect(refused).toMatchObject({ status: 503, headers: { 'retry-after': '5' } });

        held.req.destroy();
        await vi.waitFor(async () => expect((await send(json(200 * 1024))).status).toBe(200));
    });

    it('times out a stalled upload and frees its share', async () => {
        const stalled = upload();
        stalled.req.write('a'.repeat(200 * 1024));
        await expect(stalled.response).resolves.toMatchObject({ status: 408 });
        await expect(send(json(200 * 1024))).resolves.toMatchObject({ status: 200 });
        stalled.req.destroy();
    });

    it('frees the share of a body that turns out not to be JSON', async () => {
        await expect(send('a'.repeat(200 * 1024))).resolves.toMatchObject({ status: 400 });
        await expect(send(json(200 * 1024))).resolves.toMatchObject({ status: 200 });
    });
});
