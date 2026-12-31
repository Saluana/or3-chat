import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from 'node:fs';
import { basename, join } from 'node:path';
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
    isSsrAuthEnabled: isSsrAuthEnabledMock,
}));

const listInstalledExtensionsMock = vi.fn();
vi.mock('../../../admin/extensions/extension-manager', () => ({
    listInstalledExtensions: listInstalledExtensionsMock,
}));

const requirePluginAccessMock = vi.fn();
vi.mock('../../../utils/plugins/access/require-plugin-access', () => ({
    requirePluginAccess: requirePluginAccessMock,
}));

const requireCanMock = vi.fn();
vi.mock('../../../auth/can', () => ({
    requireCan: requireCanMock,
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
    evaluateSelectedPackageRuntimeEligibility: evaluateSelectedPackageRuntimeEligibilityMock,
}));

const resolvePluginPackageMock = vi.fn();
vi.mock('../../../utils/plugins/setup/discovery', () => ({
    resolvePluginPackage: (...args: unknown[]) => resolvePluginPackageMock(...args),
}));

const getEnabledPluginsMock = vi.fn();
vi.mock('../../../admin/plugins/workspace-plugin-store', () => ({
    getEnabledPlugins: getEnabledPluginsMock,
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

const handler = (await import('../[pluginId]/[...path]')).default;

function selectedPackage() {
    return {
        status: 'ready',
        pluginId: 'plugin.a',
        packageDigest: 'sha256-' + 'a'.repeat(64),
        manifest: { access: null },
        routes: [{ method: 'GET', path: 'health', handler: 'server/health.mjs' }],
    };
}

function enableModuleLoader() {
    const admin = {
        pluginRouteDispatcherEnabled: true,
        pluginModuleLoaderV2Enabled: true,
        pluginModuleLoaderV2WorkspaceIds: ['ws-1'],
        disableNonCorePlugins: false,
    };
    useRuntimeConfigMock.mockReturnValue({ admin });
}

describe('plugin route dispatcher', () => {
    let pluginDir = '';

    function installLegacyPlugin({
        routes = [{ method: 'GET', path: 'health', handler: 'server/health.get.mjs' }],
        manifestVersion,
    }: {
        routes?: Array<{ method: string; path: string; handler: string }>;
        manifestVersion?: 2;
    } = {}) {
        listInstalledExtensionsMock.mockResolvedValue([{
            kind: 'plugin',
            id: 'plugin.a',
            name: 'Plugin A',
            ...(manifestVersion && { manifestVersion }),
            version: manifestVersion === 2 ? '2.0.0' : '1.0.0',
            capabilities: [],
            path: pluginDir,
            runtime: { server: { routes } },
        }]);
    }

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
        getMethodMock.mockReturnValue('POST');
        const event = makeEvent();
        event.node.req.headers.origin = 'http://sibling.example.com';
        await expect(handler(event)).rejects.toMatchObject({ statusCode: 403 });
        expect(readSelectedPackageMock).not.toHaveBeenCalled();
    });

    it('hides the original loader failure', async () => {
        listInstalledExtensionsMock.mockResolvedValue([{ kind: 'plugin', id: 'plugin.a', path: pluginDir,
            runtime: { server: { routes: [{ method: 'GET', path: 'health', handler: 'missing.mjs' }] } } }]);
        await expect(handler(makeEvent())).rejects.toMatchObject({ statusCode: 500, data: undefined });
    });

    it('dispatches declared route handler', async () => {
        mkdirSync(join(pluginDir, 'server'), { recursive: true });
        writeFileSync(
            join(pluginDir, 'server', 'health.get.mjs'),
            'export default async () => ({ ok: true, source: "plugin" });',
            'utf8'
        );

        installLegacyPlugin();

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

            installLegacyPlugin({ routes: [{ method: declaredMethod, path: 'resource', handler: `server/${file}` }] });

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
        installLegacyPlugin({ routes: [] });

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
        installLegacyPlugin();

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
        readSelectedPackageMock.mockResolvedValue(selectedPackage());
        installLegacyPlugin();

        await expect(handler(makeEvent())).rejects.toMatchObject({ statusCode: 404 });
        expect(resolvePackageHandlerMock).not.toHaveBeenCalled();
    });

    it('never falls back to the V1 dispatcher for a legacy V2 archive', async () => {
        installLegacyPlugin({ manifestVersion: 2 });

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
        await expect(handler(makeEvent())).rejects.toMatchObject({ statusCode: 404 });
    });

    it('dispatches a selected V2 server route only when enabled in the request workspace', async () => {
        enableModuleLoader();
        const selected = selectedPackage();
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
        enableModuleLoader();
        readSelectedPackageMock.mockResolvedValue(selectedPackage());
        getEnabledPluginsMock.mockResolvedValue([]);

        await expect(handler(makeEvent())).rejects.toMatchObject({ statusCode: 404 });
        expect(resolvePackageHandlerMock).not.toHaveBeenCalled();
    });

    it('does not resolve a selected V2 route when package readiness is blocked', async () => {
        enableModuleLoader();
        const selected = selectedPackage();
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
        await expect(handler(makeEvent())).rejects.toMatchObject({ statusCode: 404 });
        expect(getRouterParamMock).not.toHaveBeenCalled();
        expect(listInstalledExtensionsMock).not.toHaveBeenCalled();
        expect(requirePluginAccessMock).not.toHaveBeenCalled();
    });

    it('rejects route handlers that escape plugin root', async ({ onTestFinished }) => {
        const siblingDir = `${pluginDir}-evil`;
        mkdirSync(join(siblingDir, 'server'), { recursive: true });
        onTestFinished(() => rmSync(siblingDir, { recursive: true, force: true }));
        writeFileSync(
            join(siblingDir, 'server', 'health.get.mjs'),
            'export default async () => ({ ok: true, source: "escaped" });',
            'utf8'
        );

        installLegacyPlugin({ routes: [
            { method: 'GET', path: 'health', handler: `../${basename(siblingDir)}/server/health.get.mjs` },
        ] });

        await expect(handler(makeEvent())).rejects.toMatchObject({ statusCode: 400 });
    });

    afterEach(() => {
        if (pluginDir) {
            rmSync(pluginDir, { recursive: true, force: true });
        }
    });
});
