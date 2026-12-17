import { expect, it } from 'vitest';
import { shopHostBlockers } from '../host-compatibility';

const manifest = {
    id: 'org.sample', version: '1.0.0', trust: 'trusted-host' as const,
    engines: { or3: '^0.3.0', pluginApi: '^2.1.0' },
    requestedGrants: ['tools.register.client', 'chat.tool.card', 'ai.provider', 'jobs.background'],
    dependencies: { required: [{ id: 'org.other', range: '*', features: [] }], optional: [] },
};
it.each(['image', 'video'])('accepts the current %s host and identifies missing features separately from dependencies', kind => {
    const required = ['or3-trusted-host-v2', 'or3-openrouter-' + kind + '-v1'];
    expect(shopHostBlockers({ ...manifest, features: { required, optional: ['future'] } })).toEqual([]);
    expect(shopHostBlockers({ ...manifest, features: { required: [...required, 'future'], optional: [] } }))
        .toMatchObject([{ code: 'unsupported-required-feature', expected: 'future' }]);
});
