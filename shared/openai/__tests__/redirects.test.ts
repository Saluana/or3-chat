import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { analyzeAutomaticMemory } from '../../projects/automatic-memory';
import { fetchOpenAiCatalog } from '../models';

// Contract: a configured OpenAI host cannot send the server, or project text, to another address.
let gateway: Server;
let internal: Server;
let baseUrl: string;
let gatewayPaths: string[];
let internalRequests: number;

const listen = (server: Server) => new Promise<string>(resolve => server.listen(0, '127.0.0.1',
    () => { resolve(`http://127.0.0.1:${(server.address() as AddressInfo).port}`); }));
const close = (server: Server) => new Promise<void>(resolve => { server.close(() => { resolve(); }); server.closeAllConnections(); });

beforeEach(async () => {
    gatewayPaths = [];
    internalRequests = 0;
    internal = createServer((_req, res) => {
        internalRequests += 1;
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify({ data: [{ id: 'gpt-4o', created: 1 }], choices: [{ message: { content: '{"memories":[]}' } }] }));
    });
    const internalUrl = await listen(internal);
    gateway = createServer((req, res) => {
        gatewayPaths.push(req.url!);
        let text = '';
        req.on('data', (chunk: Buffer) => { text += chunk.toString(); }).on('end', () => {
            if (req.url !== '/v1/decisions') { res.writeHead(307, { location: `${internalUrl}/private` }).end(); return; }
            res.setHeader('content-type', 'application/json');
            res.end(JSON.stringify({ model: (JSON.parse(text) as { model: string }).model, answers: [{ name: 'worth_saving', type: 'choice', choice: 'save',
                probabilities: [{ value: 'save', probability: 0.96 }, { value: 'skip', probability: 0.02 }, { value: 'uncertain', probability: 0.02 }] }] }));
        });
    });
    baseUrl = `${await listen(gateway)}/v1`;
});
afterEach(async () => { await close(gateway); await close(internal); });

it('does not follow a redirected model list', async () => {
    await expect(fetchOpenAiCatalog('fixture-key', baseUrl)).rejects.toThrow('fetch failed');
    expect(gatewayPaths).toEqual(['/v1/models']);
    expect(internalRequests).toBe(0);
});

it('does not send project memory text to a redirect target', async () => {
    await expect(analyzeAutomaticMemory({ project: { name: 'Atlas', brief: '' }, existing: [],
        messages: [{ id: 'm1', role: 'user', text: 'We always deploy on Fridays.', fresh: true }] },
    { fastModel: '@openai/gpt-6.1-sol', apiKey: 'fixture-key', baseUrl }, new AbortController().signal)).rejects.toThrow('fetch failed');
    expect(gatewayPaths).toEqual(['/v1/decisions', '/v1/chat/completions']);
    expect(internalRequests).toBe(0);
});
