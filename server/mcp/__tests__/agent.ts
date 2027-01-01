import { z } from 'zod';
import { createHmac, createHash, randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { readResult, replyResult } from '../../../shared/mcp/inbox';

export async function startAgent(baseURL: string) {
    const callbackUrl = process.env.OR3_MCP_REDIRECT_URI!;
    const routineUrl = process.env.OR3_MCP_FIXTURE_ROUTINE!;
    const routineKey = randomBytes(24).toString('hex');
    if (baseURL !== process.env.OR3_MCP_ORIGIN || !baseURL.startsWith('http://127.0.0.1:')) throw Error('Fixture only');
    const client = new Client({ name: 'scripted-inbox', version: '1' });
    const verifier = randomBytes(32).toString('base64url');
    const state = randomBytes(16).toString('hex');
    const resource = baseURL + '/api/mcp';
    const discovery = await fetch(resource);
    if (discovery.status !== 401) throw Error('MCP discovery failed ' + discovery.status);
    const metadata = /resource_metadata="([^"]+)"/.exec(discovery.headers.get('www-authenticate') ?? '')?.[1];
    if (metadata !== baseURL + '/.well-known/oauth-protected-resource/api/mcp') throw Error('Missing challenge');
    const info = await (await fetch(metadata)).json() as { authorization_servers: string[]; resource: string; scopes_supported: string[] };
    const issuer = info.authorization_servers[0];
    if (issuer !== baseURL + '/api/mcp-issuer' || info.resource !== resource) throw Error('Wrong issuer');
    const endpoints = await (await fetch(baseURL + '/.well-known/oauth-authorization-server/api/mcp-issuer')).json() as { issuer: string; authorization_endpoint: string; token_endpoint: string };
    if (endpoints.issuer !== issuer || endpoints.authorization_endpoint !== issuer + '/auth' ||
        endpoints.token_endpoint !== issuer + '/token') throw Error('Invalid issuer metadata');
    const clientParams = { client_id: 'fixture', redirect_uri: callbackUrl, resource };
    const authorizationUrl = endpoints.authorization_endpoint + '?' + new URLSearchParams({
        ...clientParams, state, response_type: 'code', scope: info.scopes_supported.join(' '),
        code_challenge: createHash('sha256').update(verifier).digest('base64url'), code_challenge_method: 'S256',
    });
    const queue: string[] = [];
    const key = randomBytes(32);
    const watch = { name: 'inbox.message', arguments: {}, delivery: { mode: 'webhook', url: routineUrl } };
    let subscription = '';
    const http = createServer(async (req, res) => {
        const url = new URL(req.url!, callbackUrl);
        if (url.pathname === '/wake' && req.headers['webhook-id']) {
            let body = '';
            for await (const part of req) body += String(part);
            const id = req.headers['webhook-id'];
            const expected = createHmac('sha256', key).update([id, req.headers['webhook-timestamp'], body].join('.')).digest('base64');
            if (req.headers['webhook-signature'] !== 'v1,' + expected) return res.writeHead(400).end();
            const payload = JSON.parse(body) as { type?: string; challenge?: string };
            if (payload.type === 'verification') return res.end(JSON.stringify({ challenge: payload.challenge }));
            const event = z.strictObject({ name: z.literal(watch.name), eventId: z.uuid(), data: z.strictObject({ requestId: z.uuid() }),
                timestamp: z.iso.datetime(), cursor: z.null() }).parse(payload);
            if (!subscription || req.headers['x-mcp-subscription-id'] !== subscription || event.eventId !== id ||
                event.data.requestId !== id) return res.writeHead(400).end();
            queue.push(event.eventId);
            return res.writeHead(202).end();
        }
        if (url.pathname === '/wake' && req.method === 'POST' && req.headers.authorization === 'Bearer ' + routineKey) {
            let body = '';
            for await (const part of req) body += part;
            const payload = JSON.parse(body) as { reference: string };
            if (Object.keys(payload).join() !== 'reference' || !/^[a-f0-9-]{36}$/.test(payload.reference))
                return res.writeHead(400).end();
            queue.push(payload.reference);
            return res.writeHead(200).end();
        }
        if (url.pathname !== '/callback' || url.searchParams.get('state') !== state) return res.writeHead(404).end();
        try {
            const response = await fetch(endpoints.token_endpoint, {
                method: 'POST', body: new URLSearchParams({ ...clientParams, grant_type: 'authorization_code',
                    code: url.searchParams.get('code')!, code_verifier: verifier }),
            });
            if (!response.ok) throw Error();
            const { access_token } = await response.json() as { access_token: string };
            await client.connect(new StreamableHTTPClientTransport(new URL(resource), {
                requestInit: { headers: { authorization: 'Bearer ' + access_token } },
            }));
            res.end('Authorized');
        } catch { res.writeHead(400).end('Authorization failed'); }
    }).listen(Number(new URL(callbackUrl).port), '127.0.0.1');
    await once(http, 'listening');
    return {
        authorizationUrl, callbackUrl, routineUrl, routineKey,
        async subscribe() {
            const { events } = await client.request({ method: 'events/list', params: {} },
                z.object({ events: z.array(z.object({ name: z.string() })) }));
            if (events[0]?.name !== watch.name) throw Error('Missing inbox event');
            const result = await client.request({ method: 'events/subscribe', params: {
                ...watch, delivery: { ...watch.delivery, secret: 'whsec_' + key.toString('base64') }, cursor: null,
            } }, z.object({ id: z.string(), refreshBefore: z.iso.datetime() }));
            if (subscription && subscription !== result.id) throw Error('Subscription changed');
            subscription = result.id;
        },
        async unsubscribe() {
            await client.request({ method: 'events/unsubscribe', params: watch }, z.object({}));
        },
        async assertDenied(requestId: string) {
            const result = await client.callTool({ name: 'inbox_reply', arguments: { requestId, text: 'done' } });
            if (!result.isError) throw Error('Another grant accepted a reply');
        },
        async renew(attachmentId: string) {
            const result = await client.callTool({ name: 'attachment_request', arguments: { attachmentId } });
            if (result.isError) throw Error('Refused');
            return z.object({ downloadUrl: z.url() }).parse(result.structuredContent).downloadUrl;
        },
        async answer(text?: string, attachments?: Record<string, string>[]) {
            const deadline = Date.now() + 20000;
            while (!queue.length && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 100));
            const reference = queue.shift();
            if (!reference) throw Error('No wake received');
            const result = await client.callTool({ name: 'inbox_read', arguments: {} });
            const item = readResult.parse(result.structuredContent).items[0];
            if (!item || item.requestId !== reference) throw Error('Unexpected request');
            const reply = async () => replyResult.parse((await client.callTool({ name: 'inbox_reply',
                arguments: { requestId: reference, text: text ?? item.text, ...(attachments && { attachments }) } })).structuredContent);
            if ((await reply()).replyId !== (await reply()).replyId) throw Error('Duplicate answer');
            return item;
        },
        async close() {
            await client.close();
            http.close();
            http.closeAllConnections();
        },
    };
}
