import { createError, defineEventHandler, deleteCookie, getHeader, getQuery, setCookie, setResponseHeader } from 'h3';
import { z } from 'zod';
import { useRuntimeConfig } from '#imports';
import { isAppSecret } from '../../../shared/auth/server/app-sign-in';
import { relayIdSchema } from '../../../shared/agents/server/relay-ids';
import { isRoute, type Route } from '../../../packages/agent-link/src/contract/provider';
import { isLinkOffer, type LinkOffer } from '../../../packages/agent-link/src/contract/linking';
import { makeRoute } from '../../../packages/agent-link/src/providers/iroh/route';
import { readAgentRelay } from '../../agents/relay';
import { assertUserOpen } from '../../utils/account-deletion/registry';
import { getClientIp, normalizeProxyTrustConfig } from '../../utils/net/request-identity';
import { enforceRateLimit } from '../../utils/rate-limit/enforce';
import { getRateLimitProvider } from '../../utils/rate-limit/store';
import { readLimitedJsonBody } from '../../utils/security/limited-json-body';
import { requireSameOriginMutation } from '../../utils/security/mutation-guard';
import { requireWorkspaceSession } from '../workspaces/_helpers';
import { denied, digest, missing, SESSION } from '../../remote-access/directory';
import { remoteDirectory } from '../../remote-access/runtime';
import { sharedReady } from '../../remote-access/websocket';
import { remoteHost } from '../../remote-access/origin';

const secret = z.string().refine(isAppSecret);
const revision = z.number().int().positive().safe();
const addressName = z.string().trim().min(3).max(32).regex(/^[A-Za-z0-9-]+$/).toLowerCase();
const id = relayIdSchema.shape.id;
const exchange = z.object({ requestId: secret, verifier: secret }).strict();
const renew = z.object({
    revision, mode: z.enum(['private', 'shared']), sharingGeneration: z.number().int().nonnegative().safe(),
    route: z.custom<Route>(isRoute),
    offer: z.custom<LinkOffer>(isLinkOffer).optional(),
    sessions: z.array(secret).max(64).optional(),
}).strict();
const cookieName = '__Host-or3-remote';
const cookieOptions = { secure: true, httpOnly: true, sameSite: 'strict', path: '/' } as const;
const macOnly = new Set(['start', 'exchange', 'admit', 'validate', 'renew', 'disconnect']);

export default defineEventHandler(async event => {
    setResponseHeader(event, 'Cache-Control', 'private, no-store');
    const directory = remoteDirectory();
    if (!directory) throw missing();
    const target = remoteHost(event, directory);
    const slug = target?.slug;
    const alias = target?.alias;
    const site = target?.site;
    const action = /^\/api\/remote-access\/([a-z/]+)$/.exec(event.path.split('?')[0] ?? '')?.[1];
    if (!action || !['GET', 'POST'].includes(event.method)) throw missing();
    const post = event.method === 'POST';
    const call = event.method + ' ' + action;
    if (macOnly.has(action)) {
        if (!post || slug || getHeader(event, 'origin') || getHeader(event, 'cookie') ||
            getHeader(event, 'content-type')?.split(';')[0]?.trim() !== 'application/json') throw denied();
    } else {
        requireSameOriginMutation(event, { intentHeader: 'x-or3-remote-intent', intentValue: 'approve', requireJson: true });
        const source = getHeader(event, 'origin');
        if (source && source !== (slug ? directory.origin(alias ?? slug, site) : directory.cloudOrigin)) throw denied();
    }
    const address = getClientIp(event, normalizeProxyTrustConfig(useRuntimeConfig(event).security.proxy))
        ?? event.node.req.socket.remoteAddress ?? 'unknown';
    const limit = action === 'start' || action === 'device/start' ? 10 : 120;
    enforceRateLimit(event, await getRateLimitProvider().checkAndRecord('remote:' + address + ':' + action.slice(0, 32), {
        windowMs: 60_000, maxRequests: limit,
    }));
    const body = post ? await readLimitedJsonBody(event, action === 'renew' ? 8192 : 4096) : null;
    function parse<T>(schema: z.ZodType<T>, value = body) {
        const result = schema.safeParse(value);
        if (!result.success) throw createError({ statusCode: 400, statusMessage: 'Invalid remote access request.' });
        return result.data;
    }
    async function relay() {
        const { url, source } = await readAgentRelay(event);
        if (!url?.startsWith('https://') || (source === 'settings' &&
            String(useRuntimeConfig(event).agentRelayToken).length < 32)) throw createError({ statusCode: 503, statusMessage: 'Remote access is unavailable.' });
        return url;
    }

    if (slug) {
        const cookie = String(event.context.remoteAccessCookie ?? '');
        switch (call) {
            case 'GET bootstrap': {
                if (!directory.reserved(slug)) throw missing();
                const origin = directory.cloudOrigin;
                if (directory.shared) {
                    try {
                        const row = directory.active(slug, Date.now());
                        if (row.mode === 'shared' && sharedReady(slug)) return { mode: 'shared', cloudOrigin: origin, revision: row.revision, hostKey: row.hostKey };
                    } catch { /* A private or offline address gives away no identity or last contact. */ }
                }
                return { mode: 'private', cloudOrigin: origin };
            }
            case 'POST device/start': {
                const { verifierHash } = parse(z.object({ verifierHash: secret }).strict());
                return directory.start({ verifierHash, slug, alias, site }, Date.now());
            }
            case 'POST device/exchange': {
                const { requestId, verifier, approval } = parse(exchange.extend({ approval: secret }));
                const result = directory.exchange(requestId, verifier, slug, Date.now(), alias, site, approval);
                if (result.pending) return result;
                if (!result.cookie) throw denied();
                setCookie(event, cookieName, result.cookie, { ...cookieOptions, maxAge: SESSION / 1000 });
                return { pending: false };
            }
            case 'POST device/logout':
                directory.logout(cookie, slug, alias, site);
                deleteCookie(event, cookieName, cookieOptions);
                return { ok: true };
            case 'GET device': {
                if (!cookie) throw denied();
                const relayUrl = await relay();
                const { row, offer } = directory.device(cookie, slug, Date.now(), alias, site);
                return { relayUrl, hostKey: row.hostKey, revision: row.revision,
                    route: makeRoute(row.endpoint!, relayUrl), offer, expiresAt: row.expiresAt, account: digest(row.slug + ':' + row.owner) };
            }
            case 'POST device/admit': {
                const device = parse(z.object({ id }).strict());
                const { row } = directory.device(cookie, slug, Date.now(), alias, site);
                return directory.admit(row, device.id, 'device', Date.now(), cookie);
            }
            default: throw missing();
        }
    }

    // The Mac never transmits a cloud cookie. A verifier proves possession of a pending
    // one-use exchange, then a scoped installation credential authorizes only its own lease.
    if (macOnly.has(action)) {
        if (action === 'start') return directory.start(parse(z.object({
            installationId: z.string().uuid(), hostKey: secret, verifierHash: secret,
        }).strict()), Date.now());
        if (action === 'exchange') {
            const { requestId, verifier } = parse(exchange);
            const relayUrl = await relay();
            const result = directory.exchange(requestId, verifier, null, Date.now());
            if (result.pending) return result;
            if (!result.binding) throw denied();
            return { pending: false, origin: directory.origin(result.binding.slug), revision: result.binding.revision,
                credential: result.credential, expiresAt: result.expiresAt, relayUrl, sharedAvailable: directory.shared };
        }
        const token = /^Bearer ([\w-]{43})$/.exec(getHeader(event, 'authorization') ?? '')?.[1];
        if (!token) throw denied();
        if (action === 'validate') {
            const input = parse(z.object({ revision, grant: secret }).strict());
            const now = Date.now();
            return directory.validate(directory.host(token, input.revision, now), input.grant, now);
        }
        if (action === 'disconnect') {
            const row = directory.host(token, parse(z.object({ revision }).strict()).revision, Date.now(), true);
            directory.withdraw(row);
            return { ok: true };
        }
        const relayUrl = await relay();
        const now = Date.now();
        if (action === 'admit') {
            const input = parse(z.object({ revision, id }).strict());
            const row = directory.host(token, input.revision, now);
            return { relayUrl, ...directory.admit(row, input.id, 'host', now) };
        }
        const input = parse(renew);
        return directory.renew(directory.host(token, input.revision, now), input, relayUrl, now,
            getHeader(event, 'x-or3-custom-origin') === '1', getHeader(event, 'x-or3-workspace-site') === '1');
    }

    const owner = (await requireWorkspaceSession(event)).user?.id;
    if (!owner) throw denied();
    assertUserOpen(owner);
    if (['GET request', 'POST approve', 'POST address/check', 'POST address'].includes(call) &&
        getHeader(event, 'x-or3-account-id') !== owner) throw denied();
    switch (call) {
        case 'GET request':
            return directory.preview(parse(secret, getQuery(event).id), owner, Date.now());
        case 'POST approve':
            return directory.approve(parse(z.object({ requestId: secret }).strict()).requestId, owner, Date.now());
        case 'GET binding':
            return directory.settings(owner, Date.now());
        case 'POST address/check':
            return directory.nameAvailable(owner, parse(z.object({ name: addressName }).strict()).name, Date.now());
        case 'POST address': {
            const input = parse(z.object({ name: addressName, enabled: z.boolean() }).strict());
            return directory.setAddress(owner, input.name, input.enabled, Date.now());
        }
        case 'POST revoke': {
            const row = directory.byOwner(owner);
            const input = parse(z.object({ revision, origin: z.string() }).strict());
            if (!row?.installationId || row.revision !== input.revision || directory.settings(owner, Date.now()).origin !== input.origin) throw denied();
            directory.withdraw(row);
            return { ok: true };
        }
        default: throw missing();
    }
});
