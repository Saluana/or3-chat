import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { H3Event } from 'h3';
import { createDescriptorKey } from '../../../../shared/plugins/descriptor-key';

vi.mock('h3', () => ({
    defineEventHandler: (handler: unknown) => handler,
    getQuery: (event: H3Event) => event.context.testQuery ?? {},
}));

const isSsrAuthEnabledMock = vi.fn(() => true);
vi.mock('../../../utils/auth/is-ssr-auth-enabled', () => ({
    isSsrAuthEnabled: isSsrAuthEnabledMock as any,
}));

const resolveSessionContextMock = vi.fn();
vi.mock('../../../auth/session', () => ({
    resolveSessionContext: resolveSessionContextMock as any,
}));

const listInstalledExtensionsMock = vi.fn();
vi.mock('../../../admin/extensions/extension-manager', () => ({
    listInstalledExtensions: listInstalledExtensionsMock as any,
}));

const getWorkspaceSettingsStoreMock = vi.fn(() => ({ id: 'store' }));
vi.mock('../../../admin/stores/registry', () => ({
    getWorkspaceSettingsStore: getWorkspaceSettingsStoreMock as any,
}));

const getEnabledPluginsMock = vi.fn();
const getPluginGrantReviewMock = vi.fn();
vi.mock('../../../admin/plugins/workspace-plugin-store', () => ({
    getEnabledPlugins: getEnabledPluginsMock as any,
    getPluginGrantReview: getPluginGrantReviewMock as any,
    getPluginSettings: vi.fn(async () => ({})),
    readPluginAccessPolicy: vi.fn(() => null),
}));

const listSelectedPackagesMock = vi.fn();
vi.mock('../../../admin/plugins/package-route-catalog', () => ({
    PluginPackageRouteCatalog: class {
        listSelected = listSelectedPackagesMock;
    },
}));

const readPackageClientEntryMock = vi.fn();
vi.mock('../../../admin/plugins/package-client-entry', () => ({
    readPackageClientEntry: readPackageClientEntryMock as any,
    PluginPackageClientEntryError: class extends Error {},
}));

const checkPluginAccessMock = vi.fn();
vi.mock('../../../utils/plugins/access/require-plugin-access', () => ({
    checkPluginAccess: checkPluginAccessMock as any,
}));

const useRuntimeConfigMock = vi.fn(() => ({
    admin: { pluginRuntimeLoaderEnabled: true, disableNonCorePlugins: false },
}));
vi.mock('#imports', () => ({
    useRuntimeConfig: useRuntimeConfigMock as any,
}));

function makeEvent(testQuery?: Record<string, string>): H3Event {
    return { context: { testQuery }, node: { req: { headers: {} } } } as unknown as H3Event;
}

function legacyEntry(entry: Record<string, unknown>) {
    return {
        clientEntry: entry.clientEntry,
        hasServerRoutes: entry.hasServerRoutes,
        loadAllowed: entry.loadAllowed,
        loadDeniedReason: entry.loadDeniedReason,
    };
}

const defaultEffectivePolicy = {
    authRequired: false,
    requiredEntitlements: [],
    requiredWorkspaceRoles: [],
    mode: 'all',
};

describe('GET /api/plugins/runtime-manifest', () => {
    beforeEach(() => {
        isSsrAuthEnabledMock.mockReset().mockReturnValue(true);
        resolveSessionContextMock.mockReset().mockResolvedValue({
            authenticated: true,
            workspace: { id: 'ws-1', name: 'Workspace 1' },
        });
        listInstalledExtensionsMock.mockReset().mockResolvedValue([]);
        getWorkspaceSettingsStoreMock.mockReset().mockReturnValue({ id: 'store' });
        getEnabledPluginsMock.mockReset().mockResolvedValue([]);
        getPluginGrantReviewMock.mockReset().mockResolvedValue({
            requestedGrants: [],
            approvedGrants: [],
            revision: `sha256-${'b'.repeat(64)}`,
            status: 'current',
        });
        listSelectedPackagesMock.mockReset().mockResolvedValue([]);
        readPackageClientEntryMock.mockReset().mockResolvedValue({
            entry: 'client.mjs',
            isolation: 'host',
            digest: 'sha256-' + 'c'.repeat(64),
        });
        checkPluginAccessMock.mockReset().mockResolvedValue({
            session: { authenticated: true },
            decision: { allowed: true, reasons: [], effectivePolicy: defaultEffectivePolicy },
        });
        useRuntimeConfigMock.mockReset().mockReturnValue({
            admin: { pluginRuntimeLoaderEnabled: true, disableNonCorePlugins: false },
        });
    });

    it('returns empty manifest when SSR auth is disabled', async () => {
        isSsrAuthEnabledMock.mockReturnValue(false);
        const handler = (await import('../runtime-manifest.get')).default as (
            event: H3Event
        ) => Promise<any>;

        const result = await handler(makeEvent());
        expect(result.workspaceId).toBeNull();
        expect(result.enabledPluginIds).toEqual([]);
        expect(result.installedPluginIds).toEqual([]);
        expect(result.runtime).toEqual({});
    });

    it('does not discover installed plugins in pre-discovery safe mode', async () => {
        useRuntimeConfigMock.mockReturnValue({
            admin: { pluginRuntimeLoaderEnabled: true, disableNonCorePlugins: true },
        });
        const handler = (await import('../runtime-manifest.get')).default as (
            event: H3Event
        ) => Promise<any>;

        const result = await handler(makeEvent());

        expect(result.enabledPluginIds).toEqual([]);
        expect(resolveSessionContextMock).not.toHaveBeenCalled();
        expect(listInstalledExtensionsMock).not.toHaveBeenCalled();
        expect(getEnabledPluginsMock).not.toHaveBeenCalled();
    });

    it('limits the startup response to the workspace and skips discovery when empty', async () => {
        const handler = (await import('../runtime-manifest.get')).default;
        const empty = await handler(makeEvent({ scope: 'enabled' }));
        expect(empty.installedPluginIds).toEqual([]);
        expect(listInstalledExtensionsMock).not.toHaveBeenCalled();
        expect(listSelectedPackagesMock).toHaveBeenCalledWith([]);

        getEnabledPluginsMock.mockResolvedValue(['active']);
        listInstalledExtensionsMock.mockResolvedValue(
            ['active', 'unrelated'].map((id) => ({ kind: 'plugin', id, version: '1.0.0' }))
        );
        const startup = await handler(makeEvent({ scope: 'enabled' }));
        expect(startup.installedPluginIds).toEqual(['active']);
        expect(Object.keys(startup.runtime)).toEqual(['active']);
        expect(listSelectedPackagesMock).toHaveBeenLastCalledWith(['active']);
        expect(checkPluginAccessMock).toHaveBeenCalledTimes(1);

        const inventory = await handler(makeEvent());
        expect(inventory.installedPluginIds).toEqual(['active', 'unrelated']);
        expect(listSelectedPackagesMock).toHaveBeenLastCalledWith();
    });

    it('returns empty manifest when workspace is not resolved', async () => {
        resolveSessionContextMock.mockResolvedValue({ authenticated: true, workspace: undefined });
        const handler = (await import('../runtime-manifest.get')).default as (
            event: H3Event
        ) => Promise<any>;

        const result = await handler(makeEvent());
        expect(result.workspaceId).toBeNull();
        expect(result.enabledPluginIds).toEqual([]);
    });

    it('intersects enabled plugins with installed inventory and includes runtime metadata', async () => {
        listInstalledExtensionsMock.mockResolvedValue([
            {
                kind: 'plugin',
                id: 'alpha',
                name: 'Alpha',
                version: '1.0.0',
                capabilities: [],
                path: '/tmp/alpha',
                runtime: {
                    client: { entry: 'client/main.client.ts' },
                    server: { routes: [{ method: 'GET', path: 'ping', handler: 'server/ping.get.mjs' }] },
                },
            },
            {
                kind: 'plugin',
                id: 'beta',
                name: 'Beta',
                version: '1.0.0',
                capabilities: [],
                path: '/tmp/beta',
            },
            {
                kind: 'theme',
                id: 'theme-1',
                name: 'Theme',
                version: '1.0.0',
                capabilities: [],
                path: '/tmp/theme-1',
            },
        ]);
        getEnabledPluginsMock.mockResolvedValue(['alpha', 'missing', 'alpha']);

        const handler = (await import('../runtime-manifest.get')).default as (
            event: H3Event
        ) => Promise<any>;

        const result = await handler(makeEvent());
        expect(result.workspaceId).toBe('ws-1');
        expect(result.installedPluginIds).toEqual(['alpha', 'beta']);
        expect(result.enabledPluginIds).toEqual(['alpha']);
        // A V1 consumer can still select and parse its original exact fields.
        expect(legacyEntry(result.runtime.alpha)).toEqual({
            clientEntry: 'client/main.client.ts',
            hasServerRoutes: true,
            loadAllowed: true,
            loadDeniedReason: undefined,
        });
        expect(legacyEntry(result.runtime.beta)).toEqual({
            clientEntry: undefined,
            hasServerRoutes: false,
            loadAllowed: false,
            loadDeniedReason: 'plugin-disabled',
        });
        expect(result.runtime.alpha).toMatchObject({
            mediatedLifecycleCoverage: 'managed-v1-api',
            lifecycleCoverage: 'legacy-global-possible',
            descriptorStatus: 'ready',
            descriptor: {
                id: 'alpha',
                version: '1.0.0',
                manifestVersion: 1,
                pluginApiVersion: '1',
                source: 'extension',
                trust: 'trusted-host',
                workspaceId: 'ws-1',
                artifact: {
                    kind: 'bundled-v1',
                    hostBuildId: 'test-host-build',
                    moduleKey: '../../extensions/plugins/alpha/client/main.client.ts',
                    rebuildRequired: true,
                },
            },
        });
        expect(result.runtime.alpha.descriptor.policyRevision).toMatch(/^sha256-[a-f0-9]{64}$/);
        expect(result.runtime.alpha.descriptor.grantsRevision).toMatch(/^sha256-[a-f0-9]{64}$/);
        expect(result.runtime.alpha.descriptor.descriptorKey).toMatch(/^sha256-[a-f0-9]{64}$/);
        const { descriptorKey, ...identity } = result.runtime.alpha.descriptor;
        expect(await createDescriptorKey(identity)).toBe(descriptorKey);
        expect(result.runtime.beta).toMatchObject({
            mediatedLifecycleCoverage: 'managed-v1-api',
            lifecycleCoverage: 'legacy-global-possible',
            descriptorStatus: 'rebuild-required',
            rebuildRequiredReason: 'not-in-host-build',
        });
        expect(typeof result.revision).toBe('string');
        expect(result.revision.length).toBeGreaterThan(0);
    });

    it('excludes access-denied plugins from enabledPluginIds', async () => {
        listInstalledExtensionsMock.mockResolvedValue([
            {
                kind: 'plugin',
                id: 'alpha',
                name: 'Alpha',
                version: '1.0.0',
                capabilities: [],
                path: '/tmp/alpha',
                runtime: { client: { entry: 'plugin.client.ts' } },
            },
        ]);
        getEnabledPluginsMock.mockResolvedValue(['alpha']);
        checkPluginAccessMock.mockResolvedValue({
            session: { authenticated: true },
            decision: {
                allowed: false,
                reasons: ['insufficient-role'],
                effectivePolicy: {
                    ...defaultEffectivePolicy,
                    authRequired: true,
                    requiredWorkspaceRoles: ['owner'],
                },
            },
        });

        const handler = (await import('../runtime-manifest.get')).default as (
            event: H3Event
        ) => Promise<any>;

        const result = await handler(makeEvent());
        expect(result.enabledPluginIds).toEqual([]);
        expect(result.runtime.alpha.loadAllowed).toBe(false);
        expect(result.runtime.alpha.loadDeniedReason).toBe('insufficient-role');
        expect(result.runtime.alpha.descriptorStatus).toBe('ready');
    });

    it('publishes a selected server-only V2 package without changing the V1 lane', async () => {
        useRuntimeConfigMock.mockReturnValue({
            admin: {
                pluginRuntimeLoaderEnabled: true,
                pluginModuleLoaderV2Enabled: true,
                pluginModuleLoaderV2WorkspaceIds: ['ws-1'],
                disableNonCorePlugins: false,
            },
        } as any);
        listSelectedPackagesMock.mockResolvedValue([
            {
                status: 'ready',
                pluginId: 'package-alpha',
                packageDigest: `sha256-${'a'.repeat(64)}`,
                routes: [{ method: 'GET', path: 'health', handler: 'server/health.mjs' }],
                manifest: {
                    kind: 'plugin',
                    id: 'package-alpha',
                    name: 'Package Alpha',
                    icon: 'assets/app-icon.webp',
                    version: '1.0.0',
                    capabilities: [],
                    manifestVersion: 2,
                    engines: { or3: '^0.3.0', pluginApi: '^2.0.0' },
                    runtime: {
                        server: {
                            entry: 'server/index.mjs',
                            routes: [{ method: 'GET', path: 'health', handler: 'server/health.mjs' }],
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
                },
            },
        ]);
        getEnabledPluginsMock.mockResolvedValue(['package-alpha']);

        const handler = (await import('../runtime-manifest.get')).default as (
            event: H3Event
        ) => Promise<any>;
        const result = await handler(makeEvent());

        expect(result.enabledPluginIds).toEqual(['package-alpha']);
        expect(result.runtime['package-alpha']).toMatchObject({
            lifecycleCoverage: 'managed-v2',
            descriptorStatus: 'ready',
            descriptor: {
                manifestVersion: 2,
                source: 'package',
                icon: {
                    path: 'assets/app-icon.webp',
                    mediaType: 'image/webp',
                },
                artifact: {
                    kind: 'package-v2',
                    packageDigest: `sha256-${'a'.repeat(64)}`,
                },
            },
        });
    });

    it('publishes a selected trusted-host client entry for the proved host loader', async () => {
        useRuntimeConfigMock.mockReturnValue({
            admin: {
                pluginRuntimeLoaderEnabled: true,
                pluginModuleLoaderV2Enabled: true,
                pluginModuleLoaderV2WorkspaceIds: ['ws-1'],
                disableNonCorePlugins: false,
            },
        } as any);
        listSelectedPackagesMock.mockResolvedValue([{
            status: 'ready',
            pluginId: 'host-plugin',
            packageDigest: 'sha256-' + 'a'.repeat(64),
            routes: [],
            manifest: {
                kind: 'plugin', id: 'host-plugin', name: 'Host Plugin', version: '1.0.0',
                capabilities: [], manifestVersion: 2,
                engines: { or3: '^0.3.0', pluginApi: '^2.0.0' },
                runtime: { client: { entry: 'client.mjs', format: 'esm', isolation: 'host' } },
                requestedGrants: [], features: { required: [], optional: [] },
                dependencies: { required: [], optional: [] },
                trust: 'trusted-host', settings: { version: 1 },
                stateCompatibility: { version: 1, reads: { minimum: 1, maximum: 1 }, rollback: 'safe' },
            },
        }]);
        getEnabledPluginsMock.mockResolvedValue(['host-plugin']);

        const handler = (await import('../runtime-manifest.get')).default as (
            event: H3Event
        ) => Promise<any>;
        const result = await handler(makeEvent());
        expect(result.runtime['host-plugin']).toMatchObject({
            descriptorStatus: 'ready',
            descriptor: {
                trust: 'trusted-host',
                artifact: {
                    kind: 'package-v2',
                    clientEntry: 'client.mjs',
                    client: { entry: 'client.mjs', isolation: 'host' },
                },
            },
        });
    });

    it('reports a selected V2 package as blocked while the module-loader gate is off', async () => {
        listSelectedPackagesMock.mockResolvedValue([
            {
                status: 'ready',
                pluginId: 'package-alpha',
                packageDigest: `sha256-${'a'.repeat(64)}`,
                routes: [],
                manifest: {
                    kind: 'plugin',
                    id: 'package-alpha',
                    name: 'Package Alpha',
                    version: '1.0.0',
                    capabilities: [],
                    manifestVersion: 2,
                    engines: { or3: '^0.3.0', pluginApi: '^2.0.0' },
                    runtime: { server: { entry: 'server/index.mjs', routes: [] } },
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
                },
            },
        ]);
        getEnabledPluginsMock.mockResolvedValue(['package-alpha']);

        const handler = (await import('../runtime-manifest.get')).default as (
            event: H3Event
        ) => Promise<any>;
        const result = await handler(makeEvent());

        expect(result.enabledPluginIds).toEqual([]);
        expect(result.runtime['package-alpha']).toMatchObject({
            descriptorStatus: 'blocked',
            blockCode: 'module-loader-disabled',
            loadAllowed: false,
        });
    });

    it('binds selected direct V2 dependencies into the descriptor key', async () => {
        useRuntimeConfigMock.mockReturnValue({
            admin: {
                pluginRuntimeLoaderEnabled: true,
                pluginModuleLoaderV2Enabled: true,
                pluginModuleLoaderV2WorkspaceIds: ['ws-1'],
                disableNonCorePlugins: false,
            },
        } as any);
        type DependencySet = {
            required: Array<{ id: string; range: string; features: string[] }>;
            optional: Array<{ id: string; range: string; features: string[] }>;
        };
        const serverOnlyManifest = (
            id: string,
            dependencies: DependencySet = { required: [], optional: [] }
        ) => ({
            kind: 'plugin' as const,
            id,
            name: id,
            version: '1.0.0',
            capabilities: [],
            manifestVersion: 2 as const,
            engines: { or3: '^0.3.0', pluginApi: '^2.0.0' },
            runtime: {
                server: {
                    entry: 'server/index.mjs',
                    routes: [],
                },
            },
            requestedGrants: [],
            features: { required: [], optional: [] },
            dependencies,
            trust: 'trusted-host' as const,
            settings: { version: 1 },
            stateCompatibility: {
                version: 1,
                reads: { minimum: 1, maximum: 1 },
                rollback: 'safe' as const,
            },
        });
        const dependencyDigest = `sha256-${'d'.repeat(64)}`;
        listSelectedPackagesMock.mockResolvedValue([
            {
                status: 'ready',
                pluginId: 'dependency',
                packageDigest: dependencyDigest,
                routes: [],
                manifest: serverOnlyManifest('dependency'),
            },
            {
                status: 'ready',
                pluginId: 'dependent',
                packageDigest: `sha256-${'e'.repeat(64)}`,
                routes: [],
                manifest: serverOnlyManifest('dependent', {
                    required: [
                        { id: 'dependency', range: '^1.0.0', features: [] },
                    ],
                    optional: [],
                }),
            },
        ]);
        getEnabledPluginsMock.mockResolvedValue(['dependency', 'dependent']);
        const dependencyEnd = Date.now() + 60_000;
        checkPluginAccessMock.mockImplementation(async (_event, { pluginId }) => ({
            session: { authenticated: true },
            decision: { allowed: true, reasons: [], effectivePolicy: defaultEffectivePolicy },
            ...(pluginId === 'dependency' ? { planEndsAt: dependencyEnd } : {}),
        }));

        const handler = (await import('../runtime-manifest.get')).default as (
            event: H3Event
        ) => Promise<any>;
        const result = await handler(makeEvent());

        expect(result.enabledPluginIds).toEqual(['dependency', 'dependent']);
        expect(result.runtime.dependent.planEndsAt).toBe(dependencyEnd);
        expect(result.runtime.dependent.descriptor.resolvedDependencyKeys).toEqual([
            dependencyDigest,
        ]);
    });

    it('blocks dependents when a required package fails this workspace readiness gate', async () => {
        useRuntimeConfigMock.mockReturnValue({
            admin: {
                pluginRuntimeLoaderEnabled: true,
                pluginModuleLoaderV2Enabled: true,
                pluginModuleLoaderV2WorkspaceIds: ['ws-1'],
                disableNonCorePlugins: false,
            },
        } as any);
        const manifest = (id: string, required: string[] = []) => ({
            kind: 'plugin' as const,
            id,
            name: id,
            version: '1.0.0',
            capabilities: [],
            manifestVersion: 2 as const,
            engines: { or3: '^0.3.0', pluginApi: '^2.0.0' },
            runtime: {
                server: {
                    routes: [{ method: 'GET' as const, path: 'health', handler: 'server/health.mjs' }],
                },
            },
            requestedGrants: [],
            features: { required: [], optional: [] },
            dependencies: {
                required: required.map((id) => ({ id, range: '^1.0.0', features: [] })),
                optional: [],
            },
            trust: 'trusted-host' as const,
            settings: { version: 1 },
            stateCompatibility: {
                version: 1,
                reads: { minimum: 1, maximum: 1 },
                rollback: 'safe' as const,
            },
        });
        listSelectedPackagesMock.mockResolvedValue([
            {
                status: 'ready',
                pluginId: 'dependency',
                packageDigest: `sha256-${'d'.repeat(64)}`,
                routes: [],
                manifest: manifest('dependency'),
            },
            {
                status: 'ready',
                pluginId: 'dependent',
                packageDigest: `sha256-${'e'.repeat(64)}`,
                routes: [],
                manifest: manifest('dependent', ['dependency']),
            },
        ]);
        getEnabledPluginsMock.mockResolvedValue(['dependency', 'dependent']);
        checkPluginAccessMock.mockImplementation(async (
            _event: unknown,
            input: { pluginId: string }
        ) => ({
            session: { authenticated: true },
            decision: {
                allowed: input.pluginId !== 'dependency',
                reasons: input.pluginId === 'dependency' ? ['plugin-disabled'] : [],
                effectivePolicy: defaultEffectivePolicy,
            },
        }));

        const handler = (await import('../runtime-manifest.get')).default as (
            event: H3Event
        ) => Promise<any>;
        const result = await handler(makeEvent());

        expect(result.enabledPluginIds).toEqual([]);
        expect(result.runtime.dependency).toMatchObject({
            descriptorStatus: 'blocked',
            blockCode: 'package-policy-denied',
        });
        expect(result.runtime.dependent).toMatchObject({
            descriptorStatus: 'blocked',
            blockCode: 'package-dependency-blocked',
        });
    });

    it('preserves blocked pointer selections as explicit runtime entries', async () => {
        listSelectedPackagesMock.mockResolvedValue([
            {
                status: 'blocked',
                pluginId: 'corrupt-package',
                blockCode: 'package-pointer-unavailable',
            },
        ]);

        const handler = (await import('../runtime-manifest.get')).default as (
            event: H3Event
        ) => Promise<any>;
        const result = await handler(makeEvent());

        expect(result.installedPluginIds).toContain('corrupt-package');
        expect(result.runtime['corrupt-package']).toMatchObject({
            descriptorStatus: 'blocked',
            blockCode: 'package-pointer-unavailable',
        });
    });

    it('never serves a legacy directory for an inactive V2-owned identity', async () => {
        listSelectedPackagesMock.mockResolvedValue([
            { status: 'inactive', pluginId: 'alpha' },
        ]);
        listInstalledExtensionsMock.mockResolvedValue([
            {
                kind: 'plugin',
                id: 'alpha',
                name: 'Alpha Legacy',
                version: '9.9.9',
                capabilities: [],
                path: '/tmp/alpha-legacy',
                runtime: { client: { entry: 'plugin.client.ts' } },
            },
        ]);
        getEnabledPluginsMock.mockResolvedValue(['alpha']);

        const handler = (await import('../runtime-manifest.get')).default as (
            event: H3Event
        ) => Promise<any>;
        const result = await handler(makeEvent());

        // The id is installed but V2-owned and selects nothing: it must be
        // reported unavailable, never loaded from the same-id legacy directory.
        expect(result.installedPluginIds).toContain('alpha');
        expect(result.enabledPluginIds).toEqual([]);
        expect(result.runtime.alpha).toMatchObject({
            loadAllowed: false,
            descriptorStatus: 'blocked',
            blockCode: 'package-inactive',
        });
    });

    it('blocks selected V2 dependency cycles before issuing descriptors', async () => {
        useRuntimeConfigMock.mockReturnValue({
            admin: {
                pluginRuntimeLoaderEnabled: true,
                pluginModuleLoaderV2Enabled: true,
                pluginModuleLoaderV2WorkspaceIds: ['ws-1'],
                disableNonCorePlugins: false,
            },
        } as any);
        const manifest = (id: string, dependencyId: string) => ({
            kind: 'plugin' as const,
            id,
            name: id,
            version: '1.0.0',
            capabilities: [],
            manifestVersion: 2 as const,
            engines: { or3: '^0.3.0', pluginApi: '^2.0.0' },
            runtime: { server: { entry: 'server/index.mjs', routes: [] } },
            requestedGrants: [],
            features: { required: [], optional: [] },
            dependencies: {
                required: [{ id: dependencyId, range: '^1.0.0', features: [] }],
                optional: [],
            },
            trust: 'trusted-host' as const,
            settings: { version: 1 },
            stateCompatibility: {
                version: 1,
                reads: { minimum: 1, maximum: 1 },
                rollback: 'safe' as const,
            },
        });
        listSelectedPackagesMock.mockResolvedValue([
            {
                status: 'ready',
                pluginId: 'alpha',
                packageDigest: `sha256-${'a'.repeat(64)}`,
                routes: [],
                manifest: manifest('alpha', 'beta'),
            },
            {
                status: 'ready',
                pluginId: 'beta',
                packageDigest: `sha256-${'b'.repeat(64)}`,
                routes: [],
                manifest: manifest('beta', 'alpha'),
            },
        ]);
        getEnabledPluginsMock.mockResolvedValue(['alpha', 'beta']);

        const handler = (await import('../runtime-manifest.get')).default as (
            event: H3Event
        ) => Promise<any>;
        const result = await handler(makeEvent());

        expect(result.enabledPluginIds).toEqual([]);
        expect(result.runtime.alpha).toMatchObject({
            descriptorStatus: 'blocked',
            blockCode: 'package-dependency-blocked',
        });
        expect(result.runtime.beta).toMatchObject({
            descriptorStatus: 'blocked',
            blockCode: 'package-dependency-blocked',
        });
    });

    it('leaves legacy-directory V2 artifacts inert and explicit', async () => {
        listInstalledExtensionsMock.mockResolvedValue([
            {
                kind: 'plugin',
                id: 'legacy-v2',
                name: 'Legacy V2',
                version: '1.0.0',
                capabilities: [],
                manifestVersion: 2,
                runtime: { server: { entry: 'server.mjs', routes: [] } },
                path: '/tmp/legacy-v2',
            },
        ]);
        getEnabledPluginsMock.mockResolvedValue(['legacy-v2']);

        const handler = (await import('../runtime-manifest.get')).default as (
            event: H3Event
        ) => Promise<any>;
        const result = await handler(makeEvent());

        expect(result.enabledPluginIds).toEqual([]);
        expect(result.runtime['legacy-v2']).toMatchObject({
            descriptorStatus: 'blocked',
            blockCode: 'legacy-v2-reinstall-required',
            loadAllowed: false,
        });
    });

    it('normalizes policy and legacy capability revisions into descriptor identity', async () => {
        const plugin = {
            kind: 'plugin',
            id: 'alpha',
            name: 'Alpha',
            version: '1.0.0',
            capabilities: ['storage', 'network', 'storage'],
            path: '/tmp/alpha',
            runtime: { client: { entry: 'plugin.client.ts' } },
        };
        listInstalledExtensionsMock.mockResolvedValue([plugin]);
        getEnabledPluginsMock.mockResolvedValue(['alpha']);
        checkPluginAccessMock.mockResolvedValue({
            session: { authenticated: true },
            decision: {
                allowed: true,
                reasons: [],
                effectivePolicy: {
                    ...defaultEffectivePolicy,
                    requiredEntitlements: ['write', 'read'],
                    requiredWorkspaceRoles: ['viewer', 'owner'],
                },
            },
        });
        const handler = (await import('../runtime-manifest.get')).default as (
            event: H3Event
        ) => Promise<any>;

        const first = await handler(makeEvent());
        plugin.capabilities = ['network', 'storage'];
        checkPluginAccessMock.mockResolvedValue({
            session: { authenticated: true },
            decision: {
                allowed: true,
                reasons: [],
                effectivePolicy: {
                    ...defaultEffectivePolicy,
                    requiredEntitlements: ['read', 'write'],
                    requiredWorkspaceRoles: ['owner', 'viewer'],
                },
            },
        });
        const reordered = await handler(makeEvent());

        expect(reordered.runtime.alpha.descriptor.descriptorKey).toBe(
            first.runtime.alpha.descriptor.descriptorKey
        );
        expect(reordered.revision).toBe(first.revision);

        checkPluginAccessMock.mockResolvedValue({
            session: { authenticated: true },
            decision: {
                allowed: true,
                reasons: [],
                effectivePolicy: {
                    ...defaultEffectivePolicy,
                    requiredEntitlements: ['read'],
                    requiredWorkspaceRoles: ['owner', 'viewer'],
                },
            },
        });
        const changed = await handler(makeEvent());
        expect(changed.runtime.alpha.descriptor.descriptorKey).not.toBe(
            first.runtime.alpha.descriptor.descriptorKey
        );
        expect(changed.revision).not.toBe(first.revision);
    });
});
