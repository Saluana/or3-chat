import { expect, it } from 'vitest';
import { describeDestinationScopes, describePluginGrant } from '../grant-description';

it('discloses Connect tokens and labels signed destination scopes accurately', () => {
    expect(describePluginGrant('workspace.connections.read')).toContain('access tokens');
    expect(describeDestinationScopes(['models:read'])).toBe('Scopes: models:read');
    expect(describeDestinationScopes([])).toBe('No scopes declared');
});
