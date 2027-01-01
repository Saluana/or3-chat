import { grokCallback, grokClient, isGrok } from './clients';
import { createHmac, randomUUID } from 'node:crypto';
import { createError, type H3Event } from 'h3';
import { readAgentsSwitch } from '../api/agents/_request';
import { getAuthWorkspaceStore } from '../auth/store/registry';
import { can } from '../auth/can';
import { assertUserOpen } from '../utils/account-deletion/registry';
import { isSsrAuthEnabled } from '../utils/auth/is-ssr-auth-enabled';
import { getActiveSecretStore } from '../secrets/registry';
import { inboxProviderId, inboxStore, type Grant, type InboxStore } from './store';
import { chatGPTCallback, createIssuer, isMuse, museCallback, museClient, type IssuerOptions } from './issuer';
import { issuerAdapter, recordCipher } from './adapter';
import { getRateLimitProvider } from '../utils/rate-limit/store';
import { enforceRateLimit } from '../utils/rate-limit/enforce';
import { getClientIp, getProxyRequestHost, normalizeProxyTrustConfig } from '../utils/net/request-identity';
import { useRuntimeConfig } from '#imports';

export function audit(operation: string, outcome: string, grant?: string) {
    console.info('[mcp]', { operation, outcome, grant, at: Date.now(), correlation: randomUUID() });
}

export async function limit(event: H3Event, key: string, maxRequests: number) {
    enforceRateLimit(event, await getRateLimitProvider().checkAndRecord('mcp:' + key, {
        windowMs: 60000, maxRequests,
    }), 'Try again later.');
}

/** Who is asking and at which address, also behind a trusted proxy. */
export function visitor(event: H3Event) {
    const proxy = normalizeProxyTrustConfig(useRuntimeConfig(event).security.proxy);
    return {
        address: getClientIp(event, proxy) ?? event.node.req.socket.remoteAddress ?? 'unknown',
        host: getProxyRequestHost(event, proxy),
    };
}

export function fixtureOrigin() {
    const env = process.env;
    if ((import.meta.dev || process.env.NODE_ENV === 'test') && env.OR3_PRODUCTION_JOURNEY_TEST_HARNESS === 'true' &&
        env.TEST === 'true' && /^\d{2,5}$/.test(env.PW_PORT ?? '')) return 'http://127.0.0.1:' + env.PW_PORT;
}

function init(store: InboxStore, origin: string) {
    const env = process.env;
    const grok = env.OR3_MCP_GROK_ENABLED === 'true';
    const muse = env.OR3_MCP_MUSE_ENABLED === 'true';
    const dot = env.OR3_MCP_DOT_ENABLED === 'true';
    const clientId = dot || (!muse && !grok) ? env.OR3_MCP_CLIENT_ID! : muse ? museClient : grokClient;
    const redirectUri = dot || (!muse && !grok) ? env.OR3_MCP_REDIRECT_URI! : muse ? museCallback : grokCallback;
    const key = Buffer.from(env.OR3_MCP_KEY!, 'base64url');
    if (!clientId || key.length !== 32 || !redirectUri || !env.OR3_MCP_JWKS) throw Error('unavailable');
    if (dot && origin !== fixtureOrigin() && redirectUri !== chatGPTCallback)
        throw Error('invalid');
    const provider = createIssuer({
        origin, clientId, redirectUri, dot, muse, grok,
        cookieKey: createHmac('sha256', key).update('cookies').digest('hex'),
        jwks: JSON.parse(env.OR3_MCP_JWKS) as IssuerOptions['jwks'], adapter: issuerAdapter(store, key, origin),
    });
    return { ...provider, store, clientId, origin, dot, muse, grok,
        fixtureCallback: origin === fixtureOrigin() ? env.OR3_MCP_FIXTURE_ROUTINE : undefined, cipher: recordCipher(key, origin) };
}
let current: ReturnType<typeof init> | undefined;

export async function availability() {
    if (process.env.OR3_MCP_ENABLED !== 'true') return 'off';
    if (!isSsrAuthEnabled()) return 'no_sign_in';
    const policy = await readAgentsSwitch();
    if (!policy.enabled) return 'off';
    const store = inboxStore();
    const grok = process.env.OR3_MCP_GROK_ENABLED === 'true';
    if (grok && !store?.renewMuse) return 'no_store';
    // Older version-1 providers predate atomic cancellation and Muse recovery.
    if (!store?.cancelSetup || (process.env.OR3_MCP_MUSE_ENABLED === 'true' &&
        (!store.museSignal || !store.queuedMuse || !store.renewMuse || !store.replyOnce ||
            !store.claimMuse || !store.museRecovery || !store.retryMuse))) return 'no_store';
    try {
        if (!getActiveSecretStore()) return 'no_store';
    } catch { return 'no_store'; }
    const origin = process.env.OR3_MCP_ORIGIN;
    if (!origin || (origin !== fixtureOrigin() && !/^https:\/\/[a-z0-9.-]+$/.test(origin))) return 'no_https';
    // Only the isolated journey can use the Grok routine adapter.
    const muse = process.env.OR3_MCP_MUSE_ENABLED === 'true';
    const dot = process.env.OR3_MCP_DOT_ENABLED === 'true';
    if (origin !== fixtureOrigin() && !dot && !muse && !grok) return 'off';
    try {
        if (current?.store !== store || current.origin !== origin || current.dot !== dot || current.muse !== muse || current.grok !== grok) current = init(store, origin);
        return { ...current, generation: policy.generation };
    } catch { return 'no_sign_in'; }
}
export async function runtime() {
    const result = await availability();
    if (typeof result === 'string') throw createError({ statusCode: 404 });
    return result;
}

export async function authorize(id: string, allowConfirm = false, expectedStore?: InboxStore) {
    const { store, generation, muse, grok, dot, origin } = await runtime();
    if (expectedStore && store !== expectedStore) throw Error('denied');
    const providerId = inboxProviderId(useRuntimeConfig());
    const workspaceStore = providerId && getAuthWorkspaceStore(providerId);
    if (!workspaceStore) throw Error('unavailable');
    const g = await store.get(id);
    if (!g || !g.binding || (isGrok(g.binding) ? !grok : isMuse(g.binding) ? !muse : !dot && origin !== fixtureOrigin())) throw Error('denied');
    assertUserOpen(g.owner);
    const workspaces = await workspaceStore.listUserWorkspaces(g.owner, g.workspace);
    const member = workspaces.find(w => w.id === g.workspace);
    const session = member && { authenticated: true, user: { id: g.owner },
        workspace: { id: member.id, name: member.name }, role: member.role };
    if (!session || !can(session, 'workspace.read', { kind: 'workspace', id: g.workspace }).allowed) {
        await store.revoke(id);
        throw Error('denied');
    }
    const grant = await store.get(id);
    assertUserOpen(g.owner);
    if (inboxStore() !== store || !owns(grant, g.owner, g.workspace) || grant.generation !== generation || grant.expires <= Date.now() ||
        (!['testing', 'active'].includes(grant.status) && !(allowConfirm && grant.status === 'confirm')) || grant.binding !== g.binding) throw Error('denied');
    return { grant, store, mayUseTools: can(session, 'workspace.write', { kind: 'workspace', id: g.workspace }).allowed };
}

export function owns(grant: Grant | undefined, owner: string, workspace: string): grant is Grant {
    return !!grant && grant.owner === owner && grant.workspace === workspace;
}
