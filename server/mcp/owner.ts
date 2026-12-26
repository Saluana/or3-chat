import { createHash, randomInt, randomUUID } from 'node:crypto';
import { createError, defineEventHandler, getQuery, getRouterParam, setResponseHeader, type H3Event } from 'h3';
import { z } from 'zod';
import { requireCloudMutation } from '../utils/security/cloud-mutation';
import { requireWorkspaceSession } from '../api/workspaces/_helpers';
import { requireSameOriginMutation } from '../utils/security/mutation-guard';
import { readLimitedJsonBody } from '../utils/security/limited-json-body';
import { CLOUD_TEXT_BYTES, cloudError, connectDot, createCloudAgent, confirmCloudAgent, sendCloudTurn,
    setCloudRoutine, type CloudAgent, type CloudError } from '../../shared/mcp/cloud-agents';
import { audit, availability, limit, owns, authorize } from './runtime';
import { removeRoutine, removeStrayRoutines, saveRoutine } from './routine';
import { subscription } from './dot';
import { packQuestion, presentTurn, unpackQuestion } from './attachments';
import type { Grant } from './store';

function present(g: Grant, app: Exclude<Awaited<ReturnType<typeof availability>>, string>): CloudAgent {
    return {
        id: g.id, name: g.name, createdAt: g.created, provider: app.dot ? 'chatgpt' : 'grok', status: g.status,
        capabilities: ['inbox.read', 'inbox.reply'], delivery: app.dot
            ? { kind: 'events', ready: g.ready === 1 && !!subscription(app, g) }
            : { kind: 'routine', ready: g.ready === 1 },
        ...(['testing', 'active'].includes(g.status) ? { accessExpiresAt: g.expires } : {}),
        ...(g.status === 'confirm' && g.challenge ? { challenge: g.challenge } : {}),
        ...(['pending', 'confirm'].includes(g.status) ? { inviteExpiresAt: g.expires } : {}),
    };
}
const alphabet = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
const digest = (code: string) => createHash('sha256').update(code.replace(/[\s-]/g, '').toUpperCase()).digest('hex');
const codeInput = z.strictObject({ uid: z.string().min(1).max(256), code: z.string().min(1).max(128) });
const cursor = z.string().min(1).max(256);
const paging = z.strictObject({ after: cursor.optional(), before: cursor.optional() }).refine(q => !(q.after && q.before));
function fail(code: CloudError): never { throw Error(code); }
const statuses = { invalid: 400, too_long: 413, waiting: 409, conflict: 409, expired: 410,
    denied: 403, missing: 404, limited: 429, unavailable: 503 };
type Action = 'list' | 'invite' | 'consent' | 'confirm' | 'routine' | 'disconnect' | 'erase' | 'page' | 'send' | 'status' | 'stop';

async function handle(event: H3Event, action: Action) {
    setResponseHeader(event, 'Cache-Control', 'no-store');
    if (event.method !== 'GET') {
        requireCloudMutation(event);
        requireSameOriginMutation(event, { intentHeader: 'x-or3-agents-intent', intentValue: 'link', requireJson: true });
    }
    const app = await availability();
    if (typeof app === 'string') {
        if (action === 'list') return { unavailable: app, agents: [], providers: [] };
        fail('unavailable');
    }
    const session = await requireWorkspaceSession(event);
    const owner = session.user?.id;
    const workspace = session.workspace?.id;
    if (!owner || !workspace) fail('denied');
    await limit(event, action + ':' + owner, action === 'consent' || action === 'invite' ? 10 : 120);
    const actor = { owner, workspace };
    const { store, generation } = app;
    const body = event.method === 'GET' ? undefined : await readLimitedJsonBody(event, action === 'send' ? 1024 * 1024 : 65536);
    const view = (g: Grant) => present(g, app);
    const provider = app.dot ? 'chatgpt' : 'grok';
    if (!app.dot) await removeStrayRoutines(store, owner);
    if (action === 'list') return {
        providers: app.dot && process.env.OR3_MCP_DISPATCH !== 'true' ? [] : [{
            provider, trial: true, ...(app.dot && { setup: { endpoint: app.resource, clientId: app.clientId } }),
        }],
        agents: store.list(actor).map(g => view(g.generation === generation && (g.status === 'pending' || g.expires > Date.now()) ? g : store.revoke(g.id))),
    };
    if (action === 'invite') {
        const input = createCloudAgent.parse(body);
        if (app.dot || input.provider !== provider) fail('denied');
        const code = Array.from({ length: 8 }, () => alphabet[randomInt(alphabet.length)]).join('');
        const grant = store.invite(actor, input.name, digest(code), generation);
        return { agent: view(grant), code, clientId: app.clientId, endpoint: app.resource, expiresAt: grant.expires };
    }
    if (action === 'consent' && app.dot) {
        const input = connectDot.parse(body);
        if (input.owner !== owner || input.workspace !== workspace || process.env.OR3_MCP_DISPATCH !== 'true') fail('denied');
        let created: string | undefined;
        try {
            const redirect = await app.consent(event.node.req, event.node.res, input.uid, owner, async binding => {
                // The explicit OAuth approval is for a new, empty chat only. Reuse the store's
                // one-shot pairing and test queue without sending either code to the browser.
                const key = digest(randomUUID());
                created = store.invite(actor, input.name, key, generation).id;
                const test = String(randomInt(1000000)).padStart(6, '0');
                store.pair(actor, key, binding, test, generation);
                store.confirm(created, test);
            });
            return { redirect };
        } catch (error) {
            if (created) {
                store.revoke(created);
                store.erase(created);
            }
            throw error;
        }
    }
    if (action === 'consent') {
        const { uid, code } = codeInput.parse(body);
        const challenge = String(randomInt(1000000)).padStart(6, '0');
        let name = '';
        const redirect = await app.consent(event.node.req, event.node.res, uid, owner, async binding => {
            name = store.pair(actor, digest(code), binding, challenge, generation).name;
        });
        return { name, challenge, redirect };
    }
    const id = getRouterParam(event, 'id') ?? '';
    const g = store.get(id);
    if (!owns(g, owner, workspace)) fail('missing');
    event.context.inboxGrantId = g.id;
    switch (action) {
        case 'page': {
            const query = paging.parse(getQuery(event));
            const page = store.page(id, query.after, query.before);
            return { ...page, turns: page.turns.map(presentTurn) };
        }
        case 'status': {
            const turn = store.status(id, getRouterParam(event, 'client') ?? '') ?? fail('missing');
            const { attachment } = getQuery(event);
            if (attachment === undefined) return presentTurn(turn);
            if (typeof attachment !== 'string' || !/^\d+$/.test(attachment)) fail('invalid');
            return unpackQuestion(turn.text).files?.[Number(attachment)] ?? fail('missing');
        }
        case 'disconnect': {
            const revoked = store.revoke(id);
            if (app.dot) store.cleaned(id);
            else await removeRoutine(store, revoked);
            return view(store.get(id)!);
        }
        case 'erase':
            store.erase(id);
            return { ok: true };
        case 'confirm':
            if (g.generation !== generation) fail('denied');
            return view(store.confirm(id, confirmCloudAgent.parse(body).challenge));
        case 'routine':
            if (app.dot) fail('denied');
            return view(await saveRoutine(g, setCloudRoutine.parse(body)));
        case 'send': {
            if (body && typeof body === 'object' && 'text' in body && typeof body.text === 'string' &&
                Buffer.byteLength(body.text) > CLOUD_TEXT_BYTES) fail('too_long');
            const input = sendCloudTurn.parse(body);
            await authorize(id);
            if (app.dot && (!subscription(app, g) || process.env.OR3_MCP_DISPATCH !== 'true')) fail('denied');
            return presentTurn(store.send(id, input.clientId, packQuestion(input.text, input.attachments)));
        }
        case 'stop':
            await authorize(id);
            return presentTurn(store.stop(id, getRouterParam(event, 'request') ?? ''));
    }
}

export function ownerRoute(action: Action) {
    return defineEventHandler(async event => {
        try {
            const response = await handle(event, action);
            // Open chats read every few seconds. Record what changed, and every refusal.
            if (event.method !== 'GET') audit(action, 'ok', event.context.inboxGrantId as string | undefined);
            return response;
        } catch (error) {
            const status = (error as { statusCode?: number } | null)?.statusCode;
            const known = cloudError.safeParse(error instanceof Error ? error.message : '');
            const code = known.success ? known.data : error instanceof z.ZodError || status === 400 ? 'invalid'
                : status === 413 ? 'too_long' : status === 429 ? 'limited'
                : status === 401 || status === 403 ? 'denied' : action === 'consent' ? 'missing' : 'unavailable';
            audit(action, code, event.context.inboxGrantId as string | undefined);
            throw createError({ statusCode: status ?? statuses[code], data: { code } });
        }
    });
}
