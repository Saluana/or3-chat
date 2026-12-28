import { createHash, createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { McpError, type ServerCapabilities } from '@modelcontextprotocol/sdk/types.js';
import { request } from 'undici';
import { z } from 'zod';
import { validateWebhookUrl } from '../utils/webhooks/url-validator';
import { createSsrfSafeAgent } from '../utils/webhooks/ssrf-safe-agent';
import { removeCurrentIssuer, replaceIssuer, type Grant, type InboxStore } from './store';
import type { recordCipher } from './adapter';

const name = 'inbox.message';
const kind = 'DotEvent';
const secret = z.string().regex(/^whsec_[A-Za-z0-9+/]{32,86}={0,2}$/).refine(value => {
    const key = Buffer.from(value.slice(6), 'base64');
    return key.length >= 24 && key.length <= 64 && key.toString('base64').replace(/=+$/, '') === value.slice(6).replace(/=+$/, '');
});
const delivery = z.object({ mode: z.literal('webhook'), url: z.url().max(4096) });
const identity = z.object({ name: z.literal(name), arguments: z.strictObject({}).optional(), delivery });
const subscribe = identity.extend({
    delivery: delivery.extend({ secret }), cursor: z.null().optional(), ttlMs: z.number().int().positive().nullish(),
});
type Subscription = {
    id: string; url: string; secret: string; verified: number; renewed?: number; expires: number;
    previous?: { secret: string; until: number };
};
type App = { store: InboxStore; cipher: ReturnType<typeof recordCipher>; fixtureCallback?: string };
const subscriptionId = (grant: Grant, url: string) =>
    createHash('sha256').update(JSON.stringify([grant.id, grant.binding, name, {}, url])).digest('hex');

// The issuer table already expires records and atomically drops them on grant revocation.
export async function subscription({ store, cipher }: App, g: Grant) {
    const row = await store.findIssuer(kind, g.id);
    if (!row) return;
    const sub = cipher.open(kind + g.id, row.payload) as Subscription;
    if (sub.expires > Date.now() && sub.id === subscriptionId(g, sub.url)) return { ...sub, sealed: row.payload };
}

async function post(app: App, sub: Subscription, id: string, payload: object, beforeSend?: () => Promise<void>) {
    const url = new URL(sub.url);
    if (url.hash || url.username || url.password) throw Error('invalid');
    const local = app.fixtureCallback === sub.url && url.hostname === '127.0.0.1' && url.protocol === 'http:';
    if (!local) await validateWebhookUrl(sub.url, { requireHttps: true });
    if (beforeSend) await beforeSend();
    const dispatcher = local ? undefined : createSsrfSafeAgent();
    const body = JSON.stringify(payload);
    const time = String(Math.floor(Date.now() / 1000));
    const keys = [sub.secret];
    if (sub.previous && sub.previous.until > Date.now()) keys.push(sub.previous.secret);
    const signatures = keys.map(key => 'v1,' + createHmac('sha256', Buffer.from(key.slice(6), 'base64'))
        .update([id, time, body].join('.')).digest('base64'));
    try {
        const response = await request(url, {
            method: 'POST', dispatcher, signal: AbortSignal.timeout(8000), body,
            headers: { 'content-type': 'application/json', 'webhook-id': id, 'webhook-timestamp': time,
                'webhook-signature': signatures.join(' '), 'x-mcp-subscription-id': sub.id },
        });
        const status = response.statusCode;
        if (!beforeSend && status >= 200 && status < 300) {
            let data = '';
            response.body.setEncoding('utf8');
            for await (const chunk of response.body) {
                data += String(chunk);
                if (data.length > 4096) throw Error('invalid');
            }
            return { status, echo: z.object({ challenge: z.string() }).parse(JSON.parse(data)).challenge };
        }
        await response.body.dump({ limit: 4096 });
        return { status };
    } finally { await dispatcher?.destroy(); }
}

export function registerDot(server: McpServer, app: App, access: () => Promise<{ grant: Grant }>) {
    // ChatGPT reads this top-level extension on initialize. The SDK hasn't typed Events yet.
    const capabilities: ServerCapabilities & { events: object } = { events: {} };
    server.server.registerCapabilities(capabilities);
    server.server.setRequestHandler(z.object({ method: z.literal('events/list') }), async () => ({
        events: [{
            name, description: 'A new message is waiting in the connected OR3 inbox.', delivery: ['webhook'],
            inputSchema: { type: 'object', properties: {}, additionalProperties: false },
            payloadSchema: { type: 'object', properties: { requestId: { type: 'string' } },
                required: ['requestId'], additionalProperties: false },
        }],
    }));
    server.server.setRequestHandler(z.object({ method: z.literal('events/subscribe'), params: subscribe }), async ({ params }) => {
        const { grant } = await access();
        const { url, secret } = params.delivery;
        const id = subscriptionId(grant, url);
        const current = await subscription(app, grant);
        // A second conversation must never silently take over this inbox.
        if (current && current.id !== id) throw new McpError(-32602, 'Stop monitoring in the first chat before connecting another.');
        const now = Date.now();
        const sub: Subscription = {
            id, url, secret, renewed: now, verified: current?.verified ?? 0,
            expires: Math.min(grant.expires, now + Math.min(params.ttlMs ?? 3600000, 3600000)),
            previous: current && current.secret !== secret ? { secret: current.secret, until: now + 60000 }
                : current?.previous && current.previous.until > now ? current.previous : undefined,
        };
        if (now - sub.verified >= 300000 || current?.secret !== secret) {
            const challenge = randomUUID();
            try {
                const { echo } = await post(app, sub, randomUUID(), { type: 'verification', challenge });
                if (!echo || Buffer.byteLength(echo) !== challenge.length ||
                    !timingSafeEqual(Buffer.from(echo), Buffer.from(challenge))) throw Error('invalid');
                sub.verified = now;
            } catch (err) {
                throw new McpError(-32015, 'Callback verification failed', {
                    reason: err instanceof Error && err.name === 'TimeoutError' ? 'timeout' : 'challenge_failed',
                });
            }
        }
        await access();
        await app.store.reserveRoutine(grant.id);
        if (sub.expires <= Date.now() || !await replaceIssuer(app.store, current?.sealed ?? null, {
            kind, id: grant.id, binding: grant.binding, owner: grant.owner, uid: null,
            payload: app.cipher.seal(kind + grant.id, sub), expires: sub.expires,
        })) throw new McpError(-32602, 'Subscription changed. Try again.');
        await app.store.routine(grant.id);
        return { id, refreshBefore: new Date(sub.expires).toISOString(), cursor: null, truncated: false };
    });
    server.server.setRequestHandler(z.object({ method: z.literal('events/unsubscribe'), params: identity }), async ({ params }) => {
        const { grant } = await access();
        const current = await subscription(app, grant);
        if (current?.id === subscriptionId(grant, params.delivery.url))
            await removeCurrentIssuer(app.store, kind, grant.id, current.sealed);
        return {};
    });
}

export async function deliverDot(app: App, grant: Grant, requestId: string, beforeSend: () => Promise<void>) {
    const sub = await subscription(app, grant);
    if (!sub) return 'deferred';
    const turn = (await app.store.page(grant.id)).turns.find(t => t.requestId === requestId);
    if (!turn) return 'uncertain';
    let failure: 'failed' | 'deferred' | 'uncertain' = 'failed';
    try {
        const { status } = await post(app, sub, requestId, {
            eventId: requestId, name, timestamp: new Date(turn.createdAt).toISOString(), data: { requestId }, cursor: null,
        }, async () => {
            await beforeSend();
            const latest = await subscription(app, grant);
            if (latest?.id !== sub.id || latest.secret !== sub.secret) {
                failure = 'deferred';
                throw Error('denied');
            }
            // Once submitted, a lost response is not proof of a rejected event.
            failure = 'uncertain';
        });
        if (status >= 200 && status < 300) return 'accepted';
        if (status === 410) await removeCurrentIssuer(app.store, kind, grant.id, sub.sealed);
        // Only "failed" goes through the store's bounded retry queue.
        return status === 429 || status === 408 || status >= 500 ? 'failed' : 'uncertain';
    } catch {
        return failure;
    }
}
