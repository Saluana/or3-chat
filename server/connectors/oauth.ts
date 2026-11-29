import { createHash } from 'node:crypto';
import { containsConnectorKey } from '~/utils/connectors/credential-echo';
import { connectorFetch, connectorJson, connectorUrl } from './destination';
import { connectorFailure } from './access';
import type { Credential, OAuthEndpoints, Service } from './store';

const pkceHash = (text: string) => createHash('sha256').update(text).digest('base64url');
export const transactionRevision = (raw: string | null) => pkceHash(raw ?? '');

function wellKnown(url: URL, type: string) {
    return new URL('/.well-known/' + type + (url.pathname === '/' ? '' : url.pathname), url);
}

export async function discoverSignIn(service: Service, authorize: () => Promise<void>) {
    const resource = connectorUrl(service.url);
    const request = async (url: URL, init?: RequestInit) => {
        await authorize();
        return connectorFetch(url, init);
    };
    const challengeReply = await request(resource, { method: 'POST', headers: {
        'content-type': 'application/json', accept: 'application/json, text/event-stream',
    }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {
        protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'OR3 Chat', version: '1' },
    } }) });
    const challenge = challengeReply.status === 401 ? challengeReply.headers.get('www-authenticate') : null;
    await challengeReply.body?.cancel();
    const advertised = /(?:^|[ ,])resource_metadata="([^"]+)"/i.exec(challenge ?? '')?.[1];
    const resourceMetadataUrl = advertised ? connectorUrl(advertised, resource.origin) : wellKnown(resource, 'oauth-protected-resource');
    let metadata = await request(resourceMetadataUrl);
    if (!advertised && resource.pathname !== '/' && metadata.status === 404) {
        await metadata.body?.cancel();
        metadata = await request(new URL('/.well-known/oauth-protected-resource', resource));
    }
    if (!metadata.ok) { await metadata.body?.cancel(); throw connectorFailure('incompatible'); }
    const protectedResource = await connectorJson(metadata);
    const issuer = service.issuer ?? resource.origin;
    if (typeof protectedResource.resource !== 'string' || connectorUrl(protectedResource.resource).href !== resource.href ||
        !Array.isArray(protectedResource.authorization_servers) || !protectedResource.authorization_servers.includes(issuer))
        throw connectorFailure('incompatible');
    const issuerUrl = connectorUrl(issuer);
    let reply = await request(wellKnown(issuerUrl, 'oauth-authorization-server'));
    if (reply.status === 404) {
        await reply.body?.cancel();
        reply = await request(new URL(issuer.replace(/\/$/, '') + '/.well-known/openid-configuration'));
    }
    if (!reply.ok) { await reply.body?.cancel(); throw connectorFailure('incompatible'); }
    const authorizationServer = await connectorJson(reply);
    if (authorizationServer.issuer !== issuer || !Array.isArray(authorizationServer.code_challenge_methods_supported)
        || !authorizationServer.code_challenge_methods_supported.includes('S256') ||
        (Array.isArray(authorizationServer.token_endpoint_auth_methods_supported) &&
        !authorizationServer.token_endpoint_auth_methods_supported.includes('none'))) throw connectorFailure('incompatible');
    const endpoint = (value: unknown) => typeof value === 'string' ? connectorUrl(value, issuerUrl.origin).href : undefined;
    const authorizeUrl = endpoint(authorizationServer.authorization_endpoint);
    const token = endpoint(authorizationServer.token_endpoint);
    if (!authorizeUrl || !token) throw connectorFailure('incompatible');
    const scopeChallenge = /(?:^|[ ,])scope="([^"]+)"/i.exec(challenge ?? '')?.[1];
    const scopes = scopeChallenge ?? (Array.isArray(protectedResource.scopes_supported)
        ? protectedResource.scopes_supported.filter(value => typeof value === 'string').join(' ') : '');
    return { authorizeUrl, scopes: scopes.slice(0, 1024), issuerParameter: authorizationServer.authorization_response_iss_parameter_supported === true,
        oauth: { issuer, token, revocation: endpoint(authorizationServer.revocation_endpoint), userinfo: endpoint(authorizationServer.userinfo_endpoint) } };
}

export function signInUrl(authorization: Awaited<ReturnType<typeof discoverSignIn>>, service: Service,
    redirect: string, state: string, verifier: string) {
    const url = new URL(authorization.authorizeUrl);
    url.search = new URLSearchParams({ response_type: 'code', client_id: service.clientId!, redirect_uri: redirect,
        state, code_challenge: pkceHash(verifier), code_challenge_method: 'S256', resource: service.url,
        ...(authorization.scopes ? { scope: authorization.scopes } : {}) }).toString();
    return url.href;
}

export const bearer = /^[A-Za-z0-9._~+/-]+=*$/;
function bearerValue(value: unknown) {
    return typeof value === 'string' && value.length <= 8192 && bearer.test(value) ? value : undefined;
}

async function exchange(service: Service, oauth: OAuthEndpoints, parameters: Record<string, string>, authorize: () => Promise<void>) {
    await authorize();
    const reply = await connectorFetch(connectorUrl(oauth.token, new URL(oauth.issuer).origin), {
        method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
        body: new URLSearchParams({ ...parameters, client_id: service.clientId!, resource: service.url }).toString(),
    });
    const result = await connectorJson(reply);
    if (!reply.ok && (result.error === 'invalid_grant' || result.error === 'invalid_token')) return null;
    const accessToken = bearerValue(result.access_token);
    const refreshToken = typeof result.refresh_token === 'string' && result.refresh_token.length > 0
        && result.refresh_token.length <= 8192 ? result.refresh_token : undefined;
    if (!reply.ok || !accessToken || typeof result.token_type !== 'string' || result.token_type.toLowerCase() !== 'bearer'
        || (result.refresh_token !== undefined && !refreshToken)) throw connectorFailure('temporary-failure');
    const expiresAt = typeof result.expires_in === 'number' && Number.isFinite(result.expires_in)
        ? Date.now() + Math.max(0, Math.min(result.expires_in, 31_536_000)) * 1000 : undefined;
    return { accessToken, refreshToken, expiresAt, oauth };
}

export async function exchangeCode(service: Service, oauth: OAuthEndpoints, code: string, verifier: string, redirect: string,
    authorize: () => Promise<void>) {
    const credential = await exchange(service, oauth, { grant_type: 'authorization_code', code,
        code_verifier: verifier, redirect_uri: redirect }, authorize);
    if (!credential) throw connectorFailure('temporary-failure');
    let account = null;
    let accountId = null;
    if (oauth.userinfo) {
        await authorize();
        const reply = await connectorFetch(connectorUrl(oauth.userinfo, new URL(oauth.issuer).origin),
            { headers: { authorization: 'Bearer ' + credential.accessToken, accept: 'application/json' } });
        if (reply.ok) {
            const info = await connectorJson(reply);
            const clean = (value: unknown) => typeof value === 'string' && value.length > 0 && value.length <= 256 &&
                !/[\p{C}]/u.test(value) && ![credential.accessToken, credential.refreshToken, code, verifier]
                    .some(secret => containsConnectorKey(value, secret)) ? value : null;
            const subject = clean(info.sub);
            if (subject) {
                accountId = pkceHash(JSON.stringify([oauth.issuer, subject]));
                account = clean(info.name) ?? clean(info.email) ?? subject;
            }
        } else await reply.body?.cancel();
    }
    return { credential, account, accountId };
}

export async function refreshCredential(service: Service, credential: Credential, authorize: () => Promise<void>) {
    if (!credential.oauth || !credential.refreshToken) return null;
    const next = await exchange(service, credential.oauth, { grant_type: 'refresh_token', refresh_token: credential.refreshToken }, authorize);
    return next && { ...next, grant: credential.grant, refreshToken: next.refreshToken ?? credential.refreshToken };
}

export async function revokeCredential(service: Service, credential: Credential, authorize: () => Promise<void>) {
    if (!credential.oauth?.revocation) return;
    const destination = connectorUrl(credential.oauth.revocation, new URL(credential.oauth.issuer).origin);
    for (const [kind, token] of [['refresh_token', credential.refreshToken], ['access_token', credential.accessToken]]) {
        if (!token) continue;
        await authorize();
        const response = await connectorFetch(destination, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' },
            body: new URLSearchParams({ client_id: service.clientId!, token, token_type_hint: kind! }).toString() });
        await response.body?.cancel();
        if (!response.ok) throw connectorFailure('temporary-failure');
    }
}
