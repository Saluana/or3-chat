import Provider, { errors, type AdapterFactory, type Configuration } from 'oidc-provider';
import { inboxScopes } from './tools';
import type { IncomingMessage, ServerResponse } from 'node:http';

export const scope = inboxScopes.parse(['inbox.read', 'inbox.reply']).join(' ');

export interface IssuerOptions {
    origin: string;
    clientId: string;
    redirectUri: string;
    cookieKey: string;
    jwks: Configuration['jwks'];
    adapter: AdapterFactory;
}

export function createIssuer(options: IssuerOptions) {
    const { origin, clientId, redirectUri, cookieKey, jwks, adapter } = options;
    const resource = origin + '/api/mcp';
    const issuer = origin + '/api/mcp-issuer';
    const provider = new Provider(issuer, {
        adapter, jwks,
        clients: [{
            application_type: redirectUri.startsWith('http://127.0.0.1:') ? 'native' : 'web',
            client_id: clientId, redirect_uris: [redirectUri],
            response_types: ['code'], grant_types: ['authorization_code', 'refresh_token'],
            token_endpoint_auth_method: 'none',
        }],
        cookies: {
            keys: [cookieKey],
            names: { session: '_or3_session', interaction: '_or3_pair', resume: '_or3_resume' },
            short: { path: '/', secure: origin.startsWith('https:') },
            long: { secure: origin.startsWith('https:') },
        },
        responseTypes: ['code'],
        pkce: { required: () => true },
        ttl: { AccessToken: 900, AuthorizationCode: 60, Interaction: 600, Grant: 86400, RefreshToken: 86400 },
        issueRefreshToken: () => true,
        expiresWithSession: () => false,
        rotateRefreshToken: true,
        features: {
            devInteractions: { enabled: false },
            userinfo: { enabled: false },
            resourceIndicators: {
                enabled: true,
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
        interactions: { url: (_ctx, interaction) => '/agents/cloud/consent?uid=' + interaction.uid },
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
        bind: (grantId: string) => Promise<void>) {
        const interaction = await provider.interactionDetails(req, res);
        const { params } = interaction;
        if (interaction.uid !== uid || params.client_id !== clientId || params.resource !== resource ||
            params.scope !== scope || params.code_challenge_method !== 'S256' || !params.code_challenge)
            throw new errors.AccessDenied();
        const grant = new provider.Grant({ accountId: owner, clientId });
        grant.addResourceScope(resource, scope);
        const grantId = await grant.save();
        try { await bind(grantId); }
        catch (error) {
            await grant.destroy();
            throw error;
        }
        return provider.interactionResult(req, res, {
            login: { accountId: owner }, consent: { grantId },
        }, { mergeWithLastSubmission: false });
    }

    async function verify(value: string) {
        const token = await provider.AccessToken.find(value);
        if (!token || token.isExpired || token.aud !== resource || token.clientId !== clientId ||
            token.scope !== scope || !token.accountId || !token.grantId) return null;
        const grant = await provider.Grant.find(token.grantId);
        if (!grant || grant.isExpired || grant.accountId !== token.accountId || grant.clientId !== clientId ||
            grant.getResourceScope(resource) !== scope) return null;
        return { owner: token.accountId, binding: token.grantId };
    }
    return { serve, consent, verify, issuer, resource };
}
