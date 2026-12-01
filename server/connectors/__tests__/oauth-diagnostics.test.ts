import { beforeEach, expect, it, vi } from 'vitest';
import { connectorFetch } from '../destination';
import { exchangeCode, isConnectorAccessToken, refreshCredential } from '../oauth';
import type { OAuthEndpoints, Service } from '../store';

vi.mock('../access', () => ({ connectorFailure: () => Object.assign(new Error('Connector sign-in unavailable'), { statusCode: 503 }) }));
vi.mock('../destination', async importOriginal => ({
    ...await importOriginal<typeof import('../destination')>(), connectorFetch: vi.fn(),
}));
const fetchToken = vi.mocked(connectorFetch);
const issuer = 'https://connector.example.test';
const service = { url: issuer + '/mcp' } as Service;
const oauth: OAuthEndpoints = { issuer, token: issuer + '/token', clientId: 'public-fixture' };
const start = (diagnostic = vi.fn()) => exchangeCode(service, oauth, 'fixture-authorization-code', 'fixture-verifier',
    'https://or3.example.test/api/connectors/oauth', async () => {}, diagnostic);
beforeEach(() => { fetchToken.mockReset(); });

it.each([
    ['invalid_grant', 400, 'token-rejected-invalid_grant'],
    ['invalid_client', 401, 'token-rejected-invalid_client'],
    ['private-upstream-string', 500, 'token-rejected-other'],
])('records only a safe OAuth error category for %s', async (error, status, stage) => {
    fetchToken.mockResolvedValue(Response.json({ error, error_description: 'Never log this' }, { status }));
    const diagnostic = vi.fn();
    await expect(start(diagnostic)).rejects.toThrow('Connector sign-in unavailable');
    expect(diagnostic.mock.calls).toEqual([[stage, status]]);
});

it.each([
    [() => new Response('private HTML', { status: 503 }), 'token-response-invalid-json', 503],
    [() => new Response('x'.repeat(33_000)), 'token-response-too-large', 200],
    [() => new Response(new ReadableStream({ start(controller) { controller.error(new Error('private body error')); } })), 'token-response-unreadable', 200],
    [() => Response.json({ access_token: 'no newline\n', token_type: 'Bearer' }), 'token-invalid-access-token-unsafe-characters', 200],
    [() => Response.json({ access_token: 'disposable-token', token_type: 'unknown' }), 'token-invalid-type', 200],
    [() => Response.json({ access_token: 'disposable-token', token_type: 'Bearer', refresh_token: null }), 'token-invalid-refresh-token', 200],
] as const)('distinguishes a response failure without recording the response', async (response, stage, status) => {
    fetchToken.mockResolvedValue(response());
    const diagnostic = vi.fn();
    await expect(start(diagnostic)).rejects.toMatchObject({ statusCode: 503 });
    expect(diagnostic.mock.calls).toEqual([[stage, status]]);
});

it('does not record transport exception text', async () => {
    fetchToken.mockRejectedValue(new Error('private transport information'));
    const diagnostic = vi.fn();
    await expect(start(diagnostic)).rejects.toThrow('Connector sign-in unavailable');
    expect(diagnostic.mock.calls).toEqual([['token-transport']]);
});

it('still exchanges a valid token without profile lookup or a failure diagnostic', async () => {
    fetchToken.mockResolvedValue(Response.json({ access_token: 'disposable-token', token_type: 'bearer' }));
    const diagnostic = vi.fn();
    await expect(start(diagnostic)).resolves.toMatchObject({ credential: { accessToken: 'disposable-token' }, account: null });
    expect(diagnostic).not.toHaveBeenCalled();
    expect(fetchToken).toHaveBeenCalledTimes(1);
});

it('keeps invalid refresh grants on the old expired-sign-in path', async () => {
    fetchToken.mockResolvedValue(Response.json({ error: 'invalid_grant' }, { status: 400 }));
    await expect(refreshCredential(service, { accessToken: 'disposable-token', refreshToken: 'disposable-refresh', grant: 'grant', oauth },
        async () => {})).resolves.toBeNull();
});

it.each([
    ['https://mcp.notion.com', 'fixture-id:opaque-token:signature'],
    ['https://mcp.canva.com', 'fixture-id:opaque-token:signature'],
    ['https://new-provider.example.test', 'version@opaque%token|signature=part'],
])('preserves the opaque OAuth token from %s through sign-in and refresh', async (provider, token) => {
    const resource = { url: provider + '/mcp' } as Service;
    const endpoints = { issuer: provider, token: provider + '/token', clientId: 'fixture' };
    const rotated = token + '-rotated';
    fetchToken.mockResolvedValueOnce(Response.json({
        access_token: token, token_type: 'Bearer', refresh_token: 'fixture-refresh',
    })).mockResolvedValueOnce(Response.json({ access_token: rotated, token_type: 'Bearer' }));
    const diagnostic = vi.fn();
    const { credential } = await exchangeCode(resource, endpoints, 'fixture-code', 'fixture-verifier',
        'http://localhost:3000/api/connectors/oauth', async () => {}, diagnostic);
    expect(credential.accessToken).toBe(token);
    expect(isConnectorAccessToken(credential.accessToken, resource, credential.oauth)).toBe(true);
    await expect(refreshCredential(resource, { ...credential, grant: 'fixture-grant' }, async () => {}))
        .resolves.toMatchObject({ accessToken: rotated, grant: 'fixture-grant' });
    expect(isConnectorAccessToken(token, service, endpoints)).toBe(false);
    expect(isConnectorAccessToken(token, resource)).toBe(false);
    expect(isConnectorAccessToken(token, resource, oauth)).toBe(false);
    expect(isConnectorAccessToken(token, resource, { ...endpoints, token: issuer + '/token' })).toBe(false);
    expect(diagnostic).not.toHaveBeenCalled();
});

it.each(['\r\n', ' ', '\t', ',second', '"quoted"', '\\escape', 'é', 'x'.repeat(8192)])(
    'does not accept an unsafe or oversized OAuth header value (%#)', async suffix => {
        fetchToken.mockResolvedValue(Response.json({ access_token: 'opaque:credential' + suffix, token_type: 'Bearer' }));
        await expect(start()).rejects.toMatchObject({ statusCode: 503 });
    },
);
