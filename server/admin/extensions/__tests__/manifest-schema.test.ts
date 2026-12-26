/* @vitest-environment node */
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { PluginV2CompatibilityManifest } from '../../../../shared/plugins/v2-compatibility';
import {
    Or3ExtensionManifestSchema,
    Or3ExtensionManifestV1Schema,
    Or3ExtensionManifestV2Schema,
} from '../types';

import { validChatHomeWidgetManifest } from '../../../../packages/plugin-sdk/src/chat-home-widget-manifest';

it('checks static preview payloads and budgets consistently in SDK and host', async () => {
    const sample = JSON.parse(await readFile(resolve('examples/plugins/workspace-calendar/or3.manifest.json'), 'utf8'));
    for (const [nodes, expected] of [
        [[{ type: 'text', text: 'Sample' }], true],
        [[{ type: 'text' }], false],
        [[{ type: 'box', children: [{ type: 'heading', text: 1 }] }], false],
        [[{ type: 'button', id: 'send', label: 'Send', action: 'send' }], false],
        [Array.from({ length: 22 }, () => ({ type: 'stack', direction: 'row', children: Array.from({ length: 48 }, () => ({ type: 'divider' })) })), false],
    ] as const) {
        sample.chatHomeWidgets[0].preview = { nodes };
        expect(validChatHomeWidgetManifest(sample)).toBe(expected);
        expect(Or3ExtensionManifestV2Schema.safeParse(sample).success).toBe(expected);
    }
});

const v1Manifest = {
    kind: 'plugin',
    id: 'legacy-plugin',
    name: 'Legacy Plugin',
    version: '1.2.3',
    description: 'Existing manifest',
    capabilities: ['chat'],
    access: { authRequired: true },
    runtime: { client: { entry: 'plugin.client.ts' } },
    legacyPrivateMetadata: { preservedOnDisk: true },
} as const;

function validV2Manifest(overrides: Record<string, unknown> = {}) {
    return {
        manifestVersion: 2,
        kind: 'plugin',
        id: 'strict-v2-plugin',
        name: 'Strict V2 Plugin',
        version: '2.0.0',
        capabilities: [],
        engines: {
            or3: '>=0.2.0 <0.4.0',
            pluginApi: '^2.0.0',
        },
        runtime: {
            client: {
                entry: 'dist/client.mjs',
                format: 'esm',
                isolation: 'host',
            },
        },
        requestedGrants: [],
        features: { required: [], optional: [] },
        dependencies: { required: [], optional: [] },
        trust: 'trusted-host',
        settings: { version: 1 },
        stateCompatibility: {
            version: 1,
            reads: { minimum: 1, maximum: 1 },
            rollback: 'safe',
        },
        ...overrides,
    };
}

describe('extension manifest version dispatch', () => {
    it('accepts an optional boolean offline declaration without coercion', () => {
        expect(Or3ExtensionManifestV2Schema.parse(validV2Manifest())).not.toHaveProperty('worksOffline');
        for (const worksOffline of [true, false]) {
            expect(Or3ExtensionManifestV2Schema.parse(validV2Manifest({ worksOffline })).worksOffline).toBe(worksOffline);
        }
        for (const worksOffline of ['true', 1, null, {}]) {
            const result = Or3ExtensionManifestV2Schema.safeParse(validV2Manifest({ worksOffline }));
            expect(result.error?.issues).toContainEqual(expect.objectContaining({ path: ['worksOffline'] }));
        }
    });

    it('admits canonical library categories and preserves legacy manifest values', () => {
        for (const libraryCategory of ['research', 'writing', 'developer-tools', 'automation', 'data', 'design', 'utilities', 'business', 'social', 'images', 'pdf', 'other', 'text', 'developer']) {
            expect(
                Or3ExtensionManifestV2Schema.parse(validV2Manifest({ libraryCategory })).libraryCategory
            ).toBe(libraryCategory);
        }
        expect(Or3ExtensionManifestV2Schema.safeParse(validV2Manifest({ libraryCategory: 'unknown' })).success).toBe(false);
    });

    it('accepts only safe PNG or WebP icon paths for V2 packages', () => {
        expect(
            Or3ExtensionManifestV2Schema.parse(
                validV2Manifest({ icon: 'assets/app-icon.webp' })
            ).icon
        ).toBe('assets/app-icon.webp');
        for (const icon of ['../icon.png', '/icon.png', 'assets/icon.svg']) {
            expect(
                Or3ExtensionManifestV2Schema.safeParse(validV2Manifest({ icon })).success
            ).toBe(false);
        }
    });

    it.each([
        ['omitted', v1Manifest],
        ['null', { ...v1Manifest, manifestVersion: null }],
        ['explicit', { ...v1Manifest, manifestVersion: 1 }],
    ])('normalizes %s V1 version selection identically', (_label, input) => {
        const expected = Or3ExtensionManifestV1Schema.parse(v1Manifest);

        expect(Or3ExtensionManifestSchema.parse(input)).toEqual(expected);
        expect(expected).not.toHaveProperty('manifestVersion');
        expect(expected).not.toHaveProperty('legacyPrivateMetadata');
    });

    it('normalizes the stored first-party V1 manifest without adding a version field', async () => {
        const source = await readFile(
            resolve(process.cwd(), 'app/theme/cyberpunk/or3.manifest.json'),
            'utf8'
        );

        const parsed = Or3ExtensionManifestSchema.parse(JSON.parse(source));

        expect(parsed).toMatchObject({ kind: 'theme', id: 'cyberpunk' });
        expect(parsed).not.toHaveProperty('manifestVersion');
    });

    it('accepts only declared fields for V2', () => {
        const valid = validV2Manifest();

        expect(Or3ExtensionManifestSchema.parse(valid)).toEqual(valid);
        expect(Or3ExtensionManifestV2Schema.safeParse(valid).success).toBe(true);
        expect(
            Or3ExtensionManifestSchema.safeParse({
                ...valid,
                undeclaredV2Field: true,
            }).success
        ).toBe(false);
    });

    it('preserves the publisher license required by reviewed marketplace releases', () => {
        const manifest = validV2Manifest({ license: 'GPL-3.0-only' });
        expect(Or3ExtensionManifestV2Schema.parse(manifest)).toEqual(manifest);
    });

    it.each(['', '   ', 'x'.repeat(129), 'MIT\nInjected'])('rejects malformed license metadata %j', (license) => {
        expect(Or3ExtensionManifestV2Schema.safeParse(validV2Manifest({ license })).success).toBe(false);
    });

    it('accepts the complete V2 package contract', () => {
        const manifest = validV2Manifest({
            runtime: {
                client: {
                    entry: 'dist/client.mjs',
                    format: 'esm',
                    isolation: 'host',
                },
                server: {
                    entry: 'dist/server.mjs',
                    routes: [
                        {
                            method: 'POST',
                            path: 'search',
                            handler: 'dist/server/search.mjs',
                            permission: 'workspace.write',
                        },
                    ],
                },
            },
            requestedGrants: ['documents.read', 'tools.register.client'],
            dependencies: {
                required: [{ id: 'acme.core', range: '^2.0.0', features: ['search'] }],
                optional: [{ id: 'acme.telemetry', range: '^1.0.0', features: [] }],
            },
            settings: { schema: 'schemas/settings.json', version: 3 },
            stateCompatibility: {
                version: 3,
                reads: { minimum: 2, maximum: 3 },
                rollback: 'migration-required',
            },
            integrity: { package: `sha256-${'a'.repeat(64)}` },
        });

        const parsed = Or3ExtensionManifestV2Schema.parse(manifest);
        const compatibilityManifest: PluginV2CompatibilityManifest = parsed;

        expect(compatibilityManifest.id).toBe('strict-v2-plugin');
    });

    it.each([
        ['non-plugin kind', { kind: 'theme' }],
        ['uppercase id', { id: 'Acme.Plugin' }],
        ['missing OR3 engine range', { engines: { or3: '', pluginApi: '^2.0.0' } }],
        ['missing API engine range', { engines: { or3: '^0.2.0', pluginApi: '' } }],
        ['invalid OR3 engine range', { engines: { or3: 'not a range', pluginApi: '^2.0.0' } }],
        ['invalid plugin version', { version: 'next' }],
        ['no runtime entrypoint', { runtime: {} }],
        [
            'server entrypoint without a route',
            {
                runtime: {
                    server: {
                        entry: 'dist/server.mjs',
                        routes: [],
                    },
                },
            },
        ],
        [
            'source runtime entrypoint',
            {
                runtime: {
                    client: {
                        entry: 'src/client.ts',
                        format: 'esm',
                        isolation: 'host',
                    },
                },
            },
        ],
        [
            'traversing runtime entrypoint',
            {
                runtime: {
                    client: {
                        entry: '../client.mjs',
                        format: 'esm',
                        isolation: 'host',
                    },
                },
            },
        ],
        ['invalid grant', { requestedGrants: ['Documents Read'] }],
        ['duplicate grants', { requestedGrants: ['documents.read', 'documents.read'] }],
        [
            'overlapping required and optional features',
            {
                features: {
                    required: ['host.storage'],
                    optional: ['host.storage'],
                },
            },
        ],
        [
            'duplicate dependency',
            {
                dependencies: {
                    required: [{ id: 'acme.core', range: '^2.0.0' }],
                    optional: [{ id: 'acme.core', range: '^2.0.0' }],
                },
            },
        ],
        [
            'empty dependency range',
            {
                dependencies: {
                    required: [{ id: 'acme.core', range: '' }],
                    optional: [],
                },
            },
        ],
        ['invalid settings version', { settings: { version: 0 } }],
        ['traversing settings schema', { settings: { schema: '../settings.json', version: 1 } }],
        [
            'inverted state read range',
            {
                stateCompatibility: {
                    version: 2,
                    reads: { minimum: 3, maximum: 1 },
                    rollback: 'safe',
                },
            },
        ],
        [
            'unreadable current state version',
            {
                stateCompatibility: {
                    version: 3,
                    reads: { minimum: 1, maximum: 2 },
                    rollback: 'safe',
                },
            },
        ],
        ['invalid package integrity', { integrity: { package: 'sha256-not-a-digest' } }],
    ])('rejects V2 contract state: %s', (_label, overrides) => {
        expect(
            Or3ExtensionManifestSchema.safeParse(validV2Manifest(overrides)).success
        ).toBe(false);
    });

    it('rejects trust and isolation combinations that cannot provide their claimed boundary', () => {
        expect(
            Or3ExtensionManifestSchema.safeParse(
                validV2Manifest({
                    trust: 'trusted-host',
                    runtime: {
                        client: {
                            entry: 'dist/client.mjs',
                            format: 'esm',
                            isolation: 'iframe',
                        },
                    },
                })
            ).success
        ).toBe(false);
        expect(
            Or3ExtensionManifestSchema.safeParse(
                validV2Manifest({
                    trust: 'isolated-client',
                    runtime: {
                        client: {
                            entry: 'dist/client.mjs',
                            format: 'esm',
                            isolation: 'host',
                        },
                    },
                })
            ).success
        ).toBe(false);
        expect(
            Or3ExtensionManifestSchema.safeParse(
                validV2Manifest({ trust: 'isolated-server' })
            ).success
        ).toBe(false);
    });

    it.each([0, 3, '2', false])('rejects unsupported manifest version %j', (version) => {
        expect(
            Or3ExtensionManifestSchema.safeParse({
                ...v1Manifest,
                manifestVersion: version,
            }).success
        ).toBe(false);
    });
});
