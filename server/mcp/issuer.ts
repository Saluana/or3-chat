import { randomBytes } from 'node:crypto';
import Provider, { errors, type AdapterFactory, type Configuration } from 'oidc-provider';
import { inboxScopes } from './tools';
import type { IncomingMessage, ServerResponse } from 'node:http';

import { grokCallback, grokClient, grokPrefix, isGrok, isMuse, museCallback, museClient } from './clients';
export { isMuse, museCallback, museClient } from './clients';
const chatGPTClient = 'https://chatgpt.com/oauth/client.json';
export const chatGPTCallback = 'https://chatgpt.com/connector_platform_oauth_redirect';
export const scope = inboxScopes.parse(['inbox.read', 'inbox.reply']).join(' ');

export interface IssuerOptions {
    origin: string;
    clientId: string;
    dot?: boolean;
    muse?: boolean;
    grok?: boolean;
    redirectUri: string;
    cookieKey: string;
    jwks: Configuration['jwks'];
    adapter: AdapterFactory;
}

export function createIssuer(options: IssuerOptions) {
    const { origin, clientId, redirectUri, cookieKey, jwks, adapter } = options;
    // Only real ChatGPT uses the public metadata document. Local test clients stay offline.
    const cimd = !!options.dot && redirectUri === chatGPTCallback;
    const muse = (id: unknown) => !!options.muse && id === museClient;
    const grok = (id: unknown) => !!options.grok && id === grokClient;
    const pull = (id: unknown) => muse(id) || grok(id);
    const allowed = (id: unknown): id is string => id === clientId || pull(id) || (cimd && id === chatGPTClient);
    if (clientId === grokClient && (!options.grok || options.dot || redirectUri !== grokCallback) ||
        clientId === museClient && (!options.muse || options.dot || redirectUri !== museCallback)) throw Error('Invalid client');
    const resource = origin + '/api/mcp';
    const issuer = origin + '/api/mcp-issuer';
    const provider = new Provider(issuer, {
        adapter, jwks, clientAuthMethods: ['none'],
        clients: [{
            application_type: redirectUri.startsWith('http://127.0.0.1:') ? 'native' : 'web',
            client_id: clientId, redirect_uris: [redirectUri],
            response_types: ['code'], grant_types: ['authorization_code', 'refresh_token'],
            token_endpoint_auth_method: 'none',
        }, ...[
            { enabled: options.muse, id: museClient, callback: museCallback },
            { enabled: options.grok, id: grokClient, callback: grokCallback },
        ].filter(c => c.enabled && c.id !== clientId).map(c => ({
            client_id: c.id, redirect_uris: [c.callback],
            response_types: ['code'] as const, grant_types: ['authorization_code', 'refresh_token'] as const,
            token_endpoint_auth_method: 'none' as const,
        }))],
        cookies: {
            keys: [cookieKey],
            names: { session: '_or3_session', interaction: '_or3_pair', resume: '_or3_resume' },
            short: { path: '/', secure: origin.startsWith('https:') },
            long: { secure: origin.startsWith('https:') },
        },
        responseTypes: ['code'],
        pkce: { required: () => true },
        ttl: { AccessToken: 900, AuthorizationCode: 60, Interaction: 600,
            Grant: (_ctx, grant) => pull(grant.clientId) ? 30 * 86400 : 86400,
            RefreshToken: (_ctx, token) => pull(token.clientId) ? 30 * 86400 : 86400, },
        issueRefreshToken: () => true,
        expiresWithSession: () => false,
        rotateRefreshToken: true,
        features: {
            devInteractions: { enabled: false },
            ...(cimd && {
                clientIdMetadataDocument: {
                    enabled: true, ack: 'draft-03',
                    allowFetch: (_ctx, id) => id === chatGPTClient,
                    allowClient: (_ctx, client) => client.clientId === chatGPTClient &&
                        client.tokenEndpointAuthMethod === 'none' &&
                        client.redirectUris?.length === 1 && client.redirectUris[0] === chatGPTCallback,
                },
            }),
            userinfo: { enabled: false },
            resourceIndicators: {
                enabled: true,
                defaultResource: (_ctx, client) => pull(client.clientId) ? resource : undefined,
                useGrantedResource: (_ctx, source) => pull(source.clientId),
                getResourceServerInfo(_ctx, indicator) {
                    if (indicator !== resource) throw new errors.InvalidTarget();
                    return { scope, audience: resource, accessTokenFormat: 'opaque', accessTokenTTL: 900 };
                },
            },
        },
        // A previous browser login must never silently authorize another connector.
        async loadExistingGrant(ctx) {
            const id = ctx.oidc.result?.consent?.grantId;
            return id ? ctx.oidc.provider.Grant.find(id) : undefined;
        },
        interactions: { url: (_ctx, interaction) => '/agents/cloud/consent?uid=' + interaction.uid +
            (grok(interaction.params.client_id) ? '&provider=grok' : muse(interaction.params.client_id) ? '&provider=muse' : options.dot ? '&provider=chatgpt' : '') },
        findAccount: (_ctx, accountId) => ({ accountId, claims: () => ({ sub: accountId }) }),
        renderError(ctx) { ctx.body = 'Authorization failed'; },
    });
    // Keep the library's error reporter from including raw authorization data.
    provider.on('server_error', () => {});
    provider.silent = true;
    // Its own addresses and cookies come from the configured origin, never from what a request claims.
    provider.proxy = true;
    const { host, protocol } = new URL(origin);
    const callback = provider.callback();

    /** Answers one request. `url` is its full path. Behind an HTTPS proxy the connection itself is plain HTTP. */
    async function serve(req: IncomingMessage, res: ServerResponse, url: string) {
        const { headers, url: before } = req;
        req.headers = { ...headers, 'x-forwarded-host': host, 'x-forwarded-proto': protocol.slice(0, -1) };
        Object.assign(req, { originalUrl: url, url: url.slice('/api/mcp-issuer'.length) });
        try { await callback(req, res); }
        finally { Object.assign(req, { headers, url: before }); }
    }

    async function consent(req: IncomingMessage, res: ServerResponse, uid: string, owner: string,
        bind: (grantId: string) => Promise<void>, expected?: 'chatgpt' | 'muse' | 'grok') {
        const interaction = await provider.interactionDetails(req, res);
        const { params } = interaction;
        const forMuse = muse(params.client_id);
        const forGrok = grok(params.client_id);
        if (interaction.uid !== uid || interaction.result || !allowed(params.client_id) ||
            (expected && expected !== (forGrok ? 'grok' : forMuse ? 'muse' : 'chatgpt')) ||
            params.redirect_uri !== (forGrok ? grokCallback : forMuse ? museCallback : redirectUri) ||
            (params.resource !== resource && !(forMuse && params.resource === undefined)) ||
            typeof params.scope !== 'string' || params.scope.split(' ').sort().join(' ') !== scope || params.code_challenge_method !== 'S256' || !params.code_challenge)
            throw new errors.AccessDenied();
        // One click creates a fresh inbox. Atomically claim the interaction before creating anything.
        if (options.dot || forMuse || forGrok) await provider.Interaction.adapter.consume(uid);
        const grant = new provider.Grant({ accountId: owner, clientId: params.client_id });
        if (forMuse || forGrok) grant.jti = (forGrok ? grokPrefix : 'muse:') + randomBytes(32).toString('base64url');
        grant.addResourceScope(resource, scope);
        const grantId = await grant.save();
        try {
            await bind(grantId);
            return await provider.interactionResult(req, res, {
                login: { accountId: owner }, consent: { grantId },
            }, { mergeWithLastSubmission: false });
        } catch (error) {
            await grant.destroy();
            throw error;
        }
    }

    async function verify(value: string) {
        const token = await provider.AccessToken.find(value);
        if (!token || token.isExpired || token.aud !== resource || !allowed(token.clientId) ||
            token.scope !== scope || !token.accountId || !token.grantId || isGrok(token.grantId) !== grok(token.clientId) ||
            isMuse(token.grantId) !== muse(token.clientId)) return null;
        const grant = await provider.Grant.find(token.grantId);
        if (!grant || grant.isExpired || grant.accountId !== token.accountId || grant.clientId !== token.clientId ||
            grant.getResourceScope(resource) !== scope) return null;
        return { owner: token.accountId, binding: token.grantId };
    }
    return { serve, consent, verify, issuer, resource, cimd };
}
