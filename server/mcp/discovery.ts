import { defineEventHandler } from 'h3';
import { runtime } from './runtime';
import { scope } from './issuer';

export default defineEventHandler(async event => {
    const { issuer, resource } = await runtime();
    const scopes_supported = scope.split(' ');
    if (event.path.startsWith('/.well-known/oauth-protected-resource/')) {
        return { resource, authorization_servers: [issuer], scopes_supported, bearer_methods_supported: ['header'] };
    }
    return {
        issuer, authorization_endpoint: issuer + '/auth', token_endpoint: issuer + '/token',
        response_types_supported: ['code'], grant_types_supported: ['authorization_code', 'refresh_token'],
        token_endpoint_auth_methods_supported: ['none'], code_challenge_methods_supported: ['S256'], scopes_supported,
    };
});
