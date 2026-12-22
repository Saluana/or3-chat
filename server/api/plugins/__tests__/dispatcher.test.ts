import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import type { H3Event } from 'h3';

const getMethodMock = vi.fn(() => 'GET');
const getRouterParamMock = vi.fn();

vi.mock('h3', () => ({
    defineEventHandler: (handler: unknown) => handler,
    getMethod: getMethodMock,
    getRequestHeader: (event: H3Event, key: string) => event.node.req.headers[key],
    getHeader: (event: H3Event, key: string) => event.node.req.headers[key],
    getRouterParam: getRouterParamMock,
    createError: (opts: { statusCode: number; statusMessage?: string; data?: unknown }) => {
        const err = new Error(opts.statusMessage ?? 'Error') as Error & {
            statusCode: number;
            data?: unknown;
        };
        err.statusCode = opts.statusCode;
        err.data = opts.data;
        return err;
    },
}));

const useRuntimeConfigMock = vi.fn(() => ({
    admin: {
        pluginRouteDispatcherEnabled: true,
        disableNonCorePlugins: false,
    },
}));
vi.mock('#imports', () => ({
    useRuntimeConfig: () => ({ ...useRuntimeConfigMock(), security: { proxy: {} } }),
}));

const isSsrAuthEnabledMock = vi.fn(() => true);
vi.mock('../../../utils/auth/is-ssr-auth-enabled', () => ({
    isSsrAuthEnabled: isSsrAuthEnabledMock as any,
}));

const listInstalledExtensionsMock = vi.fn();
vi.mock('../../../admin/extensions/extension-manager', () => ({
    listInstalledExtensions: listInstalledExtensionsMock as any,
}));

const requirePluginAccessMock = vi.fn();
vi.mock('../../../utils/plugins/access/require-plugin-access', () => ({
    requirePluginAccess: requirePluginAccessMock as any,
}));

const requireCanMock = vi.fn();
vi.mock('../../../auth/can', () => ({
    requireCan: requireCanMock as any,
}));

const readSelectedPackageMock = vi.fn();
const listSelectedPackagesMock = vi.fn();
vi.mock('../../../admin/plugins/package-route-catalog', () => ({
    PluginPackageRouteCatalog: class {
        readSelected = readSelectedPackageMock;
        listSelected = listSelectedPackagesMock;
    },
}));

const evaluateSelectedPackageRuntimeEligibilityMock = vi.fn();
vi.mock('../../../admin/plugins/package-runtime-eligibility', () => ({
    evaluateSelectedPackageRuntimeEligibility:
        evaluateSelectedPackageRuntimeEligibilityMock as any,
}));

const resolvePluginPackageMock = vi.fn();
vi.mock('../../../utils/plugins/setup/discovery', () => ({
    resolvePluginPackage: (...args: unknown[]) => resolvePluginPackageMock(...args),
}));

const getEnabledPluginsMock = vi.fn();
vi.mock('../../../admin/plugins/workspace-plugin-store', () => ({
    getEnabledPlugins: getEnabledPluginsMock as any,
}));

vi.mock('../../../admin/stores/registry', () => ({
    getWorkspaceSettingsStore: vi.fn(() => ({ id: 'settings-store' })),
}));

const resolvePackageHandlerMock = vi.fn();
vi.mock('../../../admin/plugins/server-module-resolver', () => ({
    ServerModuleResolver: class {
        createAuthorizedContext = vi.fn((value) => value);
        resolveHandler = resolvePackageHandlerMock;
    },
    ServerModuleResolverError: class ServerModuleResolverError extends Error {},
}));

function makeEvent(): H3Event {
    return { context: {}, node: { req: { headers: { host: 'chat.example.com', origin: 'http://chat.example.com' } } } } as H3Event;
}

describe('plugin route dispatcher', () => {
    let pluginDir = '';

    beforeEach(() => {
        pluginDir = mkdtempSync(join(process.cwd(), '.tmp-plugin-'));
        getMethodMock.mockReset().mockReturnValue('GET');
        getRouterParamMock.mockReset().mockImplementation((_event, key: string) => {
            if (key === 'pluginId') return 'plugin.a';
            if (key === 'path') return 'health';
            return undefined;
        });
        useRuntimeConfigMock.mockReset().mockReturnValue({
            admin: {
                pluginRouteDispatcherEnabled: true,
                disableNonCorePlugins: false,
            },
        });
        isSsrAuthEnabledMock.mockReset().mockReturnValue(true);
        listInstalledExtensionsMock.mockReset();
        readSelectedPackageMock.mockReset().mockResolvedValue({
            status: 'inactive',
            pluginId: 'plugin.a',
        });
        listSelectedPackagesMock.mockReset().mockResolvedValue([]);
        evaluateSelectedPackageRuntimeEligibilityMock.mockReset().mockResolvedValue([]);
        resolvePluginPackageMock.mockReset().mockResolvedValue({
            pluginId: 'plugin.a',
            path: pluginDir,
            source: 'extension',
            digest: null,
            manifestDigest: null,
            selectedSlot: null,
            pointerRevision: null,
            status: 'legacy',
            stateCompatibility: null,
            issues: [],
        });
        getEnabledPluginsMock.mockReset().mockResolvedValue([]);
        resolvePackageHandlerMock.mockReset();
        requirePluginAccessMock.mockReset().mockResolvedValue({
            session: {
                authenticated: true,
                workspace: { id: 'ws-1', name: 'Workspace' },
                role: 'owner',
            },
        });
        requireCanMock.mockReset();
    });

    it('blocks sibling origins before either route loader', async () => {
        const handler = (await import('../[pluginId]/[...path]')).default;
        getMethodMock.mockReturnValue('POST');
        const event = makeEvent();
        event.node.req.headers.origin = 'http://sibling.example.com';
        await expect(handler(event)).rejects.toMatchObject({ statusCode: 403 });
        expect(readSelectedPackageMock).not.toHaveBeenCalled();
    });

    it('hides the original loader failure', async () => {
        listInstalledExtensionsMock.mockResolvedValue([{ kind: 'plugin', id: 'plugin.a', path: pluginDir,
            runtime: { server: { routes: [{ method: 'GET', path: 'health', handler: 'missing.mjs' }] } } }]);
        const handler = (await import('../[pluginId]/[...path]')).default;
        await expect(handler(makeEvent())).rejects.toMatchObject({ statusCode: 500, data: undefined });
    });

    it('dispatches declared route handler', async () => {
        mkdirSync(join(pluginDir, 'server'), { recursive: true });
        writeFileSync(
            join(pluginDir, 'server', 'health.get.mjs'),
            'export default async () => ({ ok: true, source: "plugin" });',
            'utf8'
        );

        listInstalledExtensionsMock.mockResolvedValue([
            {
                kind: 'plugin',
                id: 'plugin.a',
                name: 'Plugin A',
                version: '1.0.0',
                capabilities: [],
                path: pluginDir,
                runtime: {
                    server: {
                        routes: [
                            {
                                method: 'GET',
                                path: 'health',
                                handler: 'server/health.get.mjs',
                            },
                        ],
                    },
                },
            },
        ]);

        const handler = (await import('../[pluginId]/[...path]')).default as (
            event: H3Event
        ) => Promise<any>;

        await expect(handler(makeEvent())).resolves.toEqual({ ok: true, source: 'plugin' });
        expect(requirePluginAccessMock).toHaveBeenCalledWith(
            expect.anything(),
            expect.objectContaining({ pluginId: 'plugin.a' })
        );
        expect(requireCanMock).toHaveBeenCalledWith(
            expect.anything(),
            'workspace.read',
            expect.anything()
        );
    });

    it.each([
        ['POST', 'workspace.write'],
        ['PUT', 'workspace.write'],
        ['PATCH', 'workspace.write'],
        ['DELETE', 'workspace.write'],
        ['HEAD', 'workspace.read'],
    ] as const)(
        'maps %s plugin routes to %s',
        async (method, permission) => {
            getMethodMock.mockReturnValue(method);
            getRouterParamMock.mockImplementation((_event, key: string) => {
                if (key === 'pluginId') return 'plugin.a';
                if (key === 'path') return 'resource';
                return undefined;
            });

            mkdirSync(join(pluginDir, 'server'), { recursive: true });
            const declaredMethod = method === 'HEAD' ? 'GET' : method;
            const file = `resource.${declaredMethod.toLowerCase()}.mjs`;
            writeFileSync(
                join(pluginDir, 'server', file),
                `export default async () => ({ ok: true, method: "${declaredMethod}" });`,
                'utf8'
            );

            listInstalledExtensionsMock.mockResolvedValue([
                {
                    kind: 'plugin',
                    id: 'plugin.a',
                    name: 'Plugin A',
                    version: '1.0.0',
                    capabilities: [],
                    path: pluginDir,
                    runtime: {
                        server: {
                            routes: [
                                {
                                    method: declaredMethod,
                                    path: 'resource',
                                    handler: `server/${file}`,
                                },
                            ],
                        },
                    },
                },
            ]);

            const handler = (await import('../[pluginId]/[...path]')).default as (
                event: H3Event
            ) => Promise<any>;

            await expect(handler(makeEvent())).resolves.toEqual({
                ok: true,
                method: declaredMethod,
            });
            expect(requireCanMock).toHaveBeenCalledWith(
                expect.anything(),
                permission,
                expect.anything()
            );
        }
    );

    it('returns 404 for undeclared routes', async () => {
        listInstalledExtensionsMock.mockResolvedValue([
            {
                kind: 'plugin',
                id: 'plugin.a',
                name: 'Plugin A',
                version: '1.0.0',
                capabilities: [],
                path: pluginDir,
                runtime: { server: { routes: [] } },
            },
        ]);

        const handler = (await import('../[pluginId]/[...path]')).default as (
            event: H3Event
        ) => Promise<any>;

        await expect(handler(makeEvent())).rejects.toMatchObject({ statusCode: 404 });
    });

    it('never dispatches legacy code for an inactive V2-owned identity', async () => {
        resolvePluginPackageMock.mockResolvedValue({
            pluginId: 'plugin.a',
            path: null,
            source: 'package',
            digest: null,
            manifestDigest: null,
            selectedSlot: null,
            pointerRevision: 1,
            status: 'inactive',
            stateCompatibility: null,
            issues: [],
        });
        listInstalledExtensionsMock.mockResolvedValue([
            {
                kind: 'plugin',
                id: 'plugin.a',
                name: 'Plugin A',
                version: '1.0.0',
                capabilities: [],
                path: pluginDir,
                runtime: {
                    server: {
                        routes: [
                            { method: 'GET', path: 'health', handler: 'server/health.get.mjs' },
                        ],
                    },
                },
            },
        ]);

        const handler = (await import('../[pluginId]/[...path]')).default as (
            event: H3Event
        ) => Promise<any>;

        await expect(handler(makeEvent())).rejects.toMatchObject({ statusCode: 404 });
        expect(listInstalledExtensionsMock).not.toHaveBeenCalled();
    });

    it('never dispatches legacy code when the V2 loader is disabled', async () => {
        useRuntimeConfigMock.mockReturnValue({
            admin: {
                pluginRouteDispatcherEnabled: true,
                pluginModuleLoaderV2Enabled: false,
                disableNonCorePlugins: false,
            },
        } as any);
        readSelectedPackageMock.mockResolvedValue({
            status: 'ready',
            pluginId: 'plugin.a',
            packageDigest: `sha256-${'a'.repeat(64)}`,
            manifest: { access: null },
            routes: [{ method: 'GET', path: 'health', handler: 'server/health.mjs' }],
        });
        listInstalledExtensionsMock.mockResolvedValue([
            {
                kind: 'plugin',
                id: 'plugin.a',
                name: 'Plugin A',
                version: '1.0.0',
                capabilities: [],
                path: pluginDir,
                runtime: {
                    server: {
                        routes: [
                            { method: 'GET', path: 'health', handler: 'server/health.get.mjs' },
                        ],
                    },
                },
            },
        ]);

        const handler = (await import('../[pluginId]/[...path]')).default as (
            event: H3Event
        ) => Promise<any>;

        await expect(handler(makeEvent())).rejects.toMatchObject({ statusCode: 404 });
        expect(resolvePackageHandlerMock).not.toHaveBeenCalled();
    });

    it('never falls back to the V1 dispatcher for a legacy V2 archive', async () => {
        listInstalledExtensionsMock.mockResolvedValue([
            {
                manifestVersion: 2,
                kind: 'plugin',
                id: 'plugin.a',
                name: 'Plugin A',
                version: '2.0.0',
                capabilities: [],
                path: pluginDir,
                runtime: {
                    server: {
                        routes: [
                            { method: 'GET', path: 'health', handler: 'server/health.get.mjs' },
                        ],
                    },
                },
            },
        ]);

        const handler = (await import('../[pluginId]/[...path]')).default as (
            event: H3Event
        ) => Promise<any>;

        await expect(handler(makeEvent())).rejects.toMatchObject({ statusCode: 404 });
        expect(requirePluginAccessMock).not.toHaveBeenCalled();
    });

    it('returns 404 when dispatcher disabled', async () => {
        useRuntimeConfigMock.mockReturnValue({
            admin: {
                pluginRouteDispatcherEnabled: false,
                disableNonCorePlugins: false,
            },
        });
        const handler = (await import('../[pluginId]/[...path]')).default as (
            event: H3Event
        ) => Promise<any>;

        await expect(handler(makeEvent())).rejects.toMatchObject({ statusCode: 404 });
    });

    it('dispatches a selected V2 server route only when enabled in the request workspace', async () => {
        useRuntimeConfigMock.mockReturnValue({
            admin: {
                pluginRouteDispatcherEnabled: true,
                pluginModuleLoaderV2Enabled: true,
                pluginModuleLoaderV2WorkspaceIds: ['ws-1'],
                disableNonCorePlugins: false,
            },
        } as any);
        const selected = {
            status: 'ready',
            pluginId: 'plugin.a',
            packageDigest: `sha256-${'a'.repeat(64)}`,
            manifest: { access: null },
            routes: [
                {
                    method: 'GET',
                    path: 'health',
                    handler: 'server/health.mjs',
                },
            ],
        };
        readSelectedPackageMock.mockResolvedValue(selected);
        listSelectedPackagesMock.mockResolvedValue([selected]);
        evaluateSelectedPackageRuntimeEligibilityMock.mockResolvedValue([
            {
                catalog: { pluginId: 'plugin.a' },
                status: 'ready',
                grants: { approvedGrants: [] },
            },
        ]);
        getEnabledPluginsMock.mockResolvedValue(['plugin.a']);
        resolvePackageHandlerMock.mockResolvedValue({
            handler: async () => ({ ok: true, source: 'package-v2' }),
        });

        const handler = (await import('../[pluginId]/[...path]')).default as (
            event: H3Event
        ) => Promise<any>;

        await expect(handler(makeEvent())).resolves.toEqual({
            ok: true,
            source: 'package-v2',
        });
        expect(resolvePackageHandlerMock).toHaveBeenCalledWith(
            expect.objectContaining({
                pluginId: 'plugin.a',
                packageDigest: `sha256-${'a'.repeat(64)}`,
                handlerPath: 'server/health.mjs',
            })
        );
    });

    it('does not resolve a selected V2 server handler while disabled in the workspace', async () => {
        useRuntimeConfigMock.mockReturnValue({
            admin: {
                pluginRouteDispatcherEnabled: true,
                pluginModuleLoaderV2Enabled: true,
                pluginModuleLoaderV2WorkspaceIds: ['ws-1'],
                disableNonCorePlugins: false,
            },
        } as any);
        readSelectedPackageMock.mockResolvedValue({
            status: 'ready',
            pluginId: 'plugin.a',
            packageDigest: `sha256-${'a'.repeat(64)}`,
            manifest: { access: null },
            routes: [
                {
                    method: 'GET',
                    path: 'health',
                    handler: 'server/health.mjs',
                },
            ],
        });
        getEnabledPluginsMock.mockResolvedValue([]);

        const handler = (await import('../[pluginId]/[...path]')).default as (
            event: H3Event
        ) => Promise<any>;

        await expect(handler(makeEvent())).rejects.toMatchObject({ statusCode: 404 });
        expect(resolvePackageHandlerMock).not.toHaveBeenCalled();
    });

    it('does not resolve a selected V2 route when package readiness is blocked', async () => {
        useRuntimeConfigMock.mockReturnValue({
            admin: {
                pluginRouteDispatcherEnabled: true,
                pluginModuleLoaderV2Enabled: true,
                pluginModuleLoaderV2WorkspaceIds: ['ws-1'],
                disableNonCorePlugins: false,
            },
        } as any);
        const selected = {
            status: 'ready' as const,
            pluginId: 'plugin.a',
            packageDigest: `sha256-${'a'.repeat(64)}`,
            manifest: { access: null },
            routes: [{ method: 'GET' as const, path: 'health', handler: 'server/health.mjs' }],
        };
        readSelectedPackageMock.mockResolvedValue(selected);
        listSelectedPackagesMock.mockResolvedValue([selected]);
        getEnabledPluginsMock.mockResolvedValue(['plugin.a']);
        evaluateSelectedPackageRuntimeEligibilityMock.mockResolvedValue([
            {
                catalog: { pluginId: 'plugin.a' },
                status: 'blocked',
                blockCode: 'package-grants-unreviewed',
            },
        ]);

        const handler = (await import('../[pluginId]/[...path]')).default as (
            event: H3Event
        ) => Promise<any>;

        await expect(handler(makeEvent())).rejects.toMatchObject({ statusCode: 404 });
        expect(resolvePackageHandlerMock).not.toHaveBeenCalled();
    });

    it('does not inspect or import plugin handlers in pre-discovery safe mode', async () => {
        useRuntimeConfigMock.mockReturnValue({
            admin: {
                pluginRouteDispatcherEnabled: true,
                disableNonCorePlugins: true,
            },
        });
        const handler = (await import('../[pluginId]/[...path]')).default as (
            event: H3Event
        ) => Promise<any>;

        await expect(handler(makeEvent())).rejects.toMatchObject({ statusCode: 404 });
        expect(getRouterParamMock).not.toHaveBeenCalled();
        expect(listInstalledExtensionsMock).not.toHaveBeenCalled();
        expect(requirePluginAccessMock).not.toHaveBeenCalled();
    });

    it('rejects route handlers that escape plugin root', async () => {
        const siblingDir = `${pluginDir}-evil`;
        mkdirSync(join(siblingDir, 'server'), { recursive: true });
        writeFileSync(
            join(siblingDir, 'server', 'health.get.mjs'),
            'export default async () => ({ ok: true, source: "escaped" });',
            'utf8'
        );

        listInstalledExtensionsMock.mockResolvedValue([
            {
                kind: 'plugin',
                id: 'plugin.a',
                name: 'Plugin A',
                version: '1.0.0',
                capabilities: [],
                path: pluginDir,
                runtime: {
                    server: {
                        routes: [
                            {
                                method: 'GET',
                                path: 'health',
                                handler: '../.tmp-plugin-evil/server/health.get.mjs',
                            },
                        ],
                    },
                },
            },
        ]);

        const handler = (await import('../[pluginId]/[...path]')).default as (
            event: H3Event
        ) => Promise<any>;

        await expect(handler(makeEvent())).rejects.toMatchObject({ statusCode: 400 });

        rmSync(siblingDir, { recursive: true, force: true });
    });

    afterEach(() => {
        if (pluginDir) {
            rmSync(pluginDir, { recursive: true, force: true });
        }
    });
});
