import { grokClient, isGrok, isPull } from './clients';
import { can } from '../auth/can';
import { toolAction } from '../../shared/mcp/agent-tools';
import { catalog, configure, decide, reviews } from './agent-tools';
import { createHash, randomInt, randomUUID } from 'node:crypto';
import { createError, defineEventHandler, getHeader, getQuery, getRouterParam, setResponseHeader, type H3Event } from 'h3';
import { z } from 'zod';
import { requireCloudMutation } from '../utils/security/cloud-mutation';
import { requireWorkspaceSession } from '../api/workspaces/_helpers';
import { requireSameOriginMutation } from '../utils/security/mutation-guard';
import { readLimitedJsonBody } from '../utils/security/limited-json-body';
import { CLOUD_TEXT_BYTES, cloudError, connectInbox, createCloudAgent, confirmCloudAgent, sendCloudTurn,
    setCloudRoutine, type CloudAgent, type CloudError } from '../../shared/mcp/cloud-agents';
import { audit, availability, limit, owns, authorize } from './runtime';
import { removeRoutine, removeStrayRoutines, saveRoutine } from './routine';
import { isMuse, museClient } from './issuer';
import { museDelivery, setMuseDelivery, wakeMuse } from './muse';
import { subscription } from './dot';
import { unpackReply } from './reply-files';
import { packQuestion, presentTurn, unpackQuestion } from './attachments';
import type { Grant } from './store';

async function present(g: Grant, app: Exclude<Awaited<ReturnType<typeof availability>>, string>): Promise<CloudAgent> {
    const provider = isGrok(g.binding) ? 'grok' : isMuse(g.binding) ? 'muse' :
        app.dot || app.muse || app.grok ? 'chatgpt' : 'grok';
    const sub = provider === 'chatgpt' && app.dot && g.ready === 1 ? await subscription(app, g) : undefined;
    return {
        id: g.id, name: g.name, createdAt: g.created, provider, status: g.status,
        capabilities: ['inbox.read', 'inbox.reply'],
        ...(isGrok(g.binding) ? { delivery: { kind: 'manual' as const } }
            : provider === 'muse' ? await museDelivery(app.store, g, app.origin) : app.dot
            ? { delivery: { kind: 'events' as const, ready: !!sub }, lastContactAt: sub?.renewed ?? sub?.verified }
            : { delivery: { kind: 'routine' as const, ready: g.ready === 1 } }),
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
type Action = 'tools' | 'cancelSetup' | 'wake' | 'list' | 'invite' | 'consent' | 'confirm' | 'routine' | 'disconnect' | 'erase' | 'page' | 'send' | 'status' | 'stop' | 'retry';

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
    const body = event.method === 'GET' ? undefined : await readLimitedJsonBody(event, action === 'send' ? 1280 * 1024 : 65536);
    // Older tabs validate responses strictly and used disconnect + erase for setup cancellation.
    const replyFiles = getHeader(event, 'x-or3-reply-files') === '1';
    const currentClient = getHeader(event, 'x-or3-inbox-version') === '2';
    const tools = !!store.agentTools && getHeader(event, 'x-or3-agent-tools') === '1' &&
        can(session, 'workspace.write', { kind: 'workspace', id: workspace }).allowed;
    const view = async (g: Grant) => {
        const agent = await present(g, app);
        if (currentClient) agent.revision = g.sequence;
        else delete agent.lastBackupAt;
        if (tools && agent.status === 'active') agent.tools = true;
        return agent;
    };
    const direct = app.dot || app.muse || app.grok;
    const dispatch = process.env.OR3_MCP_DISPATCH === 'true';
    if (!direct) await removeStrayRoutines(store, owner);
    if (action === 'list') return {
        providers: [
            ...app.dot && dispatch ? [{ provider: 'chatgpt', trial: true, setup: { endpoint: app.resource, clientId: app.clientId } }] : [],
            ...app.muse ? [{ provider: 'muse', trial: true, setup: { endpoint: app.resource, clientId: museClient } }] : [],
            ...app.grok ? [{ provider: 'grok', trial: true, setup: { endpoint: app.resource, clientId: grokClient } }] : [],
            ...!direct ? [{ provider: 'grok', trial: true }] : [],
        ],
        agents: await Promise.all((await store.list(actor)).map(async g => {
            if (g.generation !== generation || (g.status !== 'pending' && g.expires <= Date.now())) {
                return view(await store.revoke(g.id));
            }
            return view(g);
        })),
    };
    if (action === 'invite') {
        const input = createCloudAgent.parse(body);
        if (direct || input.provider !== 'grok') fail('denied');
        const code = Array.from({ length: 8 }, () => alphabet[randomInt(alphabet.length)]).join('');
        const grant = await store.invite(actor, input.name, digest(code), generation);
        return { agent: await view(grant), code, clientId: app.clientId, endpoint: app.resource, expiresAt: grant.expires };
    }
    if (action === 'consent' && direct) {
        const input = connectInbox.parse(body);
        if (input.owner !== owner || input.workspace !== workspace ||
            (input.provider === 'grok' ? !app.grok : input.provider === 'muse' ? !app.muse : !app.dot || !dispatch)) fail('denied');
        let created: string | undefined;
        try {
            const redirect = await app.consent(event.node.req, event.node.res, input.uid, owner, async binding => {
                // The explicit OAuth approval is for a new, empty chat only. Reuse the store's
                // one-shot pairing and test queue without sending either code to the browser.
                const key = digest(randomUUID());
                created = (await store.invite(actor, input.name, key, generation)).id;
                const test = String(randomInt(1000000)).padStart(6, '0');
                await store.pair(actor, key, binding, test, generation);
                await store.confirm(created, test);
                // A pull connector is ready to read immediately. It has no callback.
                if (isPull(binding)) await store.routine(created);
            }, input.provider);
            return { redirect };
        } catch (error) {
            if (created) await store.cancelSetup(created);
            throw error;
        }
    }
    if (action === 'consent') {
        const { uid, code } = codeInput.parse(body);
        const challenge = String(randomInt(1000000)).padStart(6, '0');
        let name = '';
        const redirect = await app.consent(event.node.req, event.node.res, uid, owner, async binding => {
            name = (await store.pair(actor, digest(code), binding, challenge, generation)).name;
        });
        return { name, challenge, redirect };
    }
    const id = getRouterParam(event, 'id') ?? '';
    const g = await store.get(id);
    if (!owns(g, owner, workspace)) fail('missing');
    event.context.inboxGrantId = g.id;
    switch (action) {
        case 'tools': {
            const { grant, mayUseTools } = await authorize(id, false, store);
            if (!tools || !mayUseTools) fail('denied');
            if (event.method === 'GET') return catalog(store, grant);
            const change = toolAction.parse(body);
            return change.action === 'set' ? configure(store, grant, change) : decide(store, grant, change);
        }
        case 'page': {
            const query = paging.parse(getQuery(event));
            const page = await store.page(id, query.after, query.before);
            // Strict older clients don't understand the optional status.
            if (!query.before && getHeader(event, 'x-or3-muse-recovery') === '1' && isMuse(g.binding) &&
                app.muse && await store.findIssuer('MuseSignal', id)) page.museRecovery = await store.museRecovery?.(id);
            return { ...page, turns: await Promise.all(page.turns.map(async turn => {
                const item = presentTurn(turn, replyFiles);
                if (tools && g.status === 'active' && turn.state === 'fetched') {
                    const calls = await reviews(store, g, turn.requestId);
                    if (calls.length) return { ...item, tools: calls };
                }
                return item;
            })) };
        }
        case 'status': {
            const turn = await store.status(id, getRouterParam(event, 'client') ?? '') ?? fail('missing');
            const { attachment } = getQuery(event);
            if (attachment === undefined) return presentTurn(turn, replyFiles);
            if (typeof attachment !== 'string') fail('invalid');
            if (/^reply-\d+$/.test(attachment)) {
                if (!turn.reply) fail('missing');
                return unpackReply(turn.reply.text).files?.[Number(attachment.slice(6))] ?? fail('missing');
            }
            if (!/^\d+$/.test(attachment)) fail('invalid');
            return unpackQuestion(turn.text).files?.[Number(attachment)] ?? fail('missing');
        }
        case 'cancelSetup': {
            await store.cancelSetup(id, !direct);
            if (!direct) {
                await removeRoutine(store, g);
                await store.erase(id);
            }
            return { ok: true };
        }
        case 'disconnect': {
            // A pre-v2 tab used this same request for Cancel setup.
            if (!currentClient) fail('conflict');
            const revoked = await store.revoke(id);
            wakeMuse(id);
            if (direct) await store.cleaned(id);
            else await removeRoutine(store, revoked);
            return view(await store.get(id) ?? fail('missing'));
        }
        case 'erase':
            if (!currentClient || g.status !== 'revoked') fail('conflict');
            await store.erase(id);
            return { ok: true };
        case 'confirm':
            if (g.generation !== generation) fail('denied');
            return view(await store.confirm(id, confirmCloudAgent.parse(body).challenge));
        case 'wake': {
            const { enabled } = z.strictObject({ enabled: z.boolean() }).parse(body);
            const { grant } = await authorize(id, false, store);
            await setMuseDelivery(store, grant, enabled);
            return view(grant);
        }
        case 'routine':
            if (direct) fail('denied');
            return view(await saveRoutine(store, g, setCloudRoutine.parse(body)));
        case 'send': {
            if (body && typeof body === 'object' && 'text' in body && typeof body.text === 'string' &&
                Buffer.byteLength(body.text) > CLOUD_TEXT_BYTES) fail('too_long');
            const input = sendCloudTurn.parse(body);
            await authorize(id, false, store);
            if (!isPull(g.binding) && app.dot && (!await subscription(app, g) || process.env.OR3_MCP_DISPATCH !== 'true')) fail('denied');
            const turn = await store.send(id, input.clientId, packQuestion(input.text, input.attachments));
            if (isMuse(g.binding)) wakeMuse(id);
            return presentTurn(turn, replyFiles);
        }
        case 'retry': {
            z.strictObject({}).parse(body);
            const { grant } = await authorize(id, false, store);
            if (!isMuse(grant.binding) || grant.status !== 'active' || !store.retryMuse ||
                !await store.findIssuer('MuseSignal', id)) fail('denied');
            await store.retryMuse(id, getRouterParam(event, 'request') ?? '');
            wakeMuse(id);
            return { ok: true };
        }
        case 'stop':
            await authorize(id, false, store);
            return presentTurn(await store.stop(id, getRouterParam(event, 'request') ?? ''), replyFiles);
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
