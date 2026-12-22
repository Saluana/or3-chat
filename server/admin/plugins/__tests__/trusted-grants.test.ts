import { describe, expect, it } from 'vitest';
import { verifyPluginV2Compatibility } from '../../../../shared/plugins/v2-compatibility';
import { trustedGrants, portableGrants } from '../../../../packages/plugin-sdk/src/testing';
import { OR3_PLUGIN_V2_GRANT_REGISTRY, OR3_PLUGIN_V2_HOST_CAPABILITIES } from '../v2-host-capabilities';

function manifest(trust: 'trusted-host' | 'isolated-client', requestedGrants: string[]) {
    return {
        id: 'fixture.plugin',
        engines: { or3: '>=0.2.0', pluginApi: '^2.0.0' },
        requestedGrants,
        features: { required: [], optional: [] },
        dependencies: { required: [], optional: [] },
        trust,
    };
}

describe('trusted tier grant qualification', () => {
    it('matches both standalone test hosts to every qualified registry entry', () => {
        for (const mode of ['trusted-host', 'isolated-client'] as const) {
            const expected = OR3_PLUGIN_V2_GRANT_REGISTRY
                .filter(entry => entry.status === 'qualified' && (!entry.trustModes || entry.trustModes.includes(mode)))
                .map(entry => entry.grant);
            expect(new Set(mode === 'trusted-host' ? trustedGrants : portableGrants)).toEqual(new Set(expected));
        }
    });
    it('keeps legacy picker requests loadable without promising a picker', () => {
        expect(verifyPluginV2Compatibility({
            manifest: manifest('trusted-host', ['files.pick']), host: OR3_PLUGIN_V2_HOST_CAPABILITIES, dependencies: [],
        }).status).toBe('compatible');
    });

    it('accepts a trusted plugin grant and refuses it for an isolated package', () => {
        const trusted = verifyPluginV2Compatibility({
            manifest: manifest('trusted-host', ['ui.sidebar.register']),
            host: OR3_PLUGIN_V2_HOST_CAPABILITIES,
            dependencies: [],
        });
        expect(trusted.status).toBe('compatible');

        const isolated = verifyPluginV2Compatibility({
            manifest: manifest('isolated-client', ['ui.sidebar.register']),
            host: OR3_PLUGIN_V2_HOST_CAPABILITIES,
            dependencies: [],
        });
        expect(isolated.status).toBe('blocked');
        if (isolated.status === 'blocked') {
            expect(isolated.reasons.map((reason) => reason.code)).toContain('unsupported-grant');
            expect(isolated.reasons[0]?.message).toContain('ui.sidebar.register');
        }
    });

    it('refuses a grant that is still unqualified', () => {
        const result = verifyPluginV2Compatibility({
            manifest: manifest('trusted-host', ['ui.confirm']),
            host: OR3_PLUGIN_V2_HOST_CAPABILITIES,
            dependencies: [],
        });
        expect(result.status).toBe('blocked');
        if (result.status === 'blocked') {
            expect(result.reasons.map((reason) => reason.code)).toEqual(['unsupported-grant']);
        }
    });
});
