import { Extension } from '@tiptap/core';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import ts from 'typescript';
import * as Vue from 'vue';
import { describe, expect, it, vi } from 'vitest';
import { createHookEngine } from '~/core/hooks/hooks';
import { createTypedHookEngine } from '~/core/hooks/typed-hooks';
import { TrustedV2ClientManager } from '~/composables/plugins/trusted-v2-manager';
import { createTrustedHostContext } from '~/composables/plugins/trusted-host-context';
import { applyTrustedEditorExtensions } from '~/composables/plugins/trusted-editor';

// Execute the actual Nuxt plugin with the HMR metadata supplied by this loader.
// The engine and contribution registry survive module disposal, as in 00-hooks.
function loadHostPlugin(hooks: ReturnType<typeof createTypedHookEngine>, dispose: Array<() => void>, overrides: Record<string, unknown> = {}, required: string[] = []) {
    const source = readFileSync(resolve(process.cwd(), 'app/plugins/02-trusted-v2-clients.client.ts'), 'utf8');
    const compiled = ts.transpileModule(source.replaceAll('import.meta.hot', '__hmr'), {
        compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
    }).outputText;
    const modules: Record<string, unknown> = {
        '@or3/plugin-sdk': {},
        '~/composables/plugins/trusted-runtime-services': { createTrustedRuntimeServices: () => ({}) },
        vue: Vue,
        '#imports': { useRuntimeConfig: () => ({ public: { ssrAuthEnabled: true, admin: { pluginRuntimeV2Enabled: true } } }) },
        '~/composables/auth/useSessionContext': { useSessionContext: () => ({ data: Vue.ref(null) }) },
        '~/core/hooks/useHooks': { useHooks: () => hooks },
        '~/composables/plugins/trusted-host-context': { createTrustedHostContext },
        '~/composables/plugins/trusted-editor': { applyTrustedEditorExtensions },
        '~/composables/plugins/trusted-v2-manager': { TrustedV2ClientManager, installTrustedV2ClientManager: () => {} },
        '~/composables/plugins/workspace-plugin-coordinator': { getWorkspacePluginCoordinator: () => ({ register: () => () => {} }) },
        '~~/shared/plugins/host-esm-facade-runtime': { createProductionModuleV2Loader: () => ({}) },
        '~~/shared/plugins/module-v2-loader': { buildPluginPackageAssetUrl: () => '' },
        '~/utils/remote-access': { isRemoteAccess: () => false },
        '~/utils/remote-plugin-api': { pluginFetch: (...args: Parameters<typeof fetch>) => fetch(...args) },
        '~/plugins/00-host-esm-facade.client': { ensureHostEsmAbi: async () => undefined },
    };
    Object.assign(modules, overrides);
    const exports: { default?: (app: { runWithContext<T>(callback: () => T): T }) => void | Promise<void> } = {};
    const require = (name: string) => {
        if (!(name in modules)) throw new Error(`Unexpected plugin dependency: ${name}`);
        required.push(name);
        return modules[name];
    };
    const evaluate = new Function('require', 'exports', 'defineNuxtPlugin', '__hmr', compiled);
    evaluate(require, exports, (plugin: unknown) => plugin, { dispose: (callback: () => void) => dispose.push(callback) });
    return exports.default!({ runWithContext: (callback) => callback() });
}

describe('trusted editor host bridge lifecycle', () => {
    it('removes the old host filter on HMR and keeps the bridge after an individual plugin is disabled', async () => {
        const hooks = createTypedHookEngine(createHookEngine());
        const hotDisposers: Array<() => void> = [];
        const trusted = createTrustedHostContext({ pluginId: 'fixture.editor.lifecycle', version: '1.0.0', grants: ['chat.editor.extension'] });
        const extension = Extension.create({ name: 'owned-extension' });
        trusted.context.contributions.register({ kind: 'editor.extension', id: 'owned-extension', definition: { extension } });
        const base = { name: 'base' };
        try {
            await loadHostPlugin(hooks, hotDisposers);
            expect(await hooks.applyFilters('ui.chat.editor:filter:extensions', [base])).toEqual([base, extension]);
            hotDisposers[0]!();
            hotDisposers[0]!();
            expect(await hooks.applyFilters('ui.chat.editor:filter:extensions', [base])).toEqual([base]);
            await loadHostPlugin(hooks, hotDisposers);
            expect(await hooks.applyFilters('ui.chat.editor:filter:extensions', [base])).toEqual([base, extension]);
            await trusted.dispose('plugin-disabled');
            expect(await hooks.applyFilters('ui.chat.editor:filter:extensions', [base])).toEqual([base]);
            const other = createTrustedHostContext({ pluginId: 'fixture.editor.other', version: '1.0.0', grants: ['chat.editor.extension'] });
            try {
                other.context.contributions.register({ kind: 'editor.extension', id: 'other-extension', definition: { extension } });
                expect(await hooks.applyFilters('ui.chat.editor:filter:extensions', [base])).toEqual([base, extension]);
            } finally { await other.dispose(); }
        } finally {
            await trusted.dispose();
            for (const dispose of hotDisposers) dispose();
        }
    });
});

describe('trusted runtime loading', () => {
    const runtimeModules = ['@or3/plugin-sdk', '~~/shared/plugins/host-esm-facade-runtime', '~~/shared/plugins/module-v2-loader'];
    const descriptor = {
        id: 'fixture.trusted', name: 'Fixture', version: '1.0.0', workspaceId: 'one',
        manifestVersion: 2, source: 'package', trust: 'trusted-host', effectiveGrants: [],
        policyRevision: 'p', grantsRevision: 'g', resolvedDependencyKeys: [], pluginApiVersion: '2.1.0',
        descriptorKey: 'sha256-fixture',
        artifact: { kind: 'package-v2', packageDigest: 'sha256-package', clientEntry: 'client.mjs',
            client: { entry: 'client.mjs', isolation: 'host', digest: 'sha256-client' }, serverRoutes: [] },
    };
    const manifest = (enabled: boolean) => ({
        workspaceId: 'one', revision: enabled ? '2' : '1', installedPluginIds: [descriptor.id],
        enabledPluginIds: enabled ? [descriptor.id] : [],
        runtime: enabled ? { [descriptor.id]: { descriptorStatus: 'ready', descriptor, lifecycleCoverage: 'managed-v2',
            hasServerRoutes: false, loadAllowed: true } } : {},
    });

    it('imports only the reviewed Mac entry on a separate workspace site and revokes its object URL', async () => {
        const { importRemoteTrustedModule } = await import('~/utils/remote-trusted-plugin');
        const { sha256Identity } = await import('~~/shared/plugins/digest');
        const api = await import('~/utils/remote-plugin-api');
        const source = 'export default 42';
        const entry = structuredClone(descriptor) as Parameters<typeof importRemoteTrustedModule>[1];
        const reviewed = { ...entry, artifact: { ...entry.artifact,
            client: { ...entry.artifact.client!, digest: await sha256Identity(source) } } };
        const load = () => importRemoteTrustedModule('/entry', reviewed, new AbortController().signal, () => true);
        const fetch = vi.spyOn(api, 'pluginFetch').mockResolvedValueOnce(new Response('changed')).mockResolvedValueOnce(new Response(source));
        // The node module loader supports data URLs instead of browser blob URLs.
        const url = 'data:text/javascript;base64,' + Buffer.from(source).toString('base64');
        const create = vi.spyOn(URL, 'createObjectURL').mockReturnValue(url);
        const revoke = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
        try {
            vi.stubGlobal('location', { origin: 'https://m-0123456789ab.or3.chat' });
            await expect(load()).rejects.toThrow('unavailable');
            expect(fetch).not.toHaveBeenCalled();
            vi.stubGlobal('location', { origin: 'https://m-0123456789ab.or3.net' });
            await expect(load()).rejects.toThrow('changed');
            expect(create).not.toHaveBeenCalled();
            expect((await load() as { default: number }).default).toBe(42);
            expect(revoke).toHaveBeenCalledWith(url);
        } finally {
            fetch.mockRestore(); create.mockRestore(); revoke.mockRestore(); vi.unstubAllGlobals();
        }
    });

    it('overlaps reviewed downloads and fences setup when authorization changes during the schema read', async () => {
        const hooks = createTypedHookEngine(createHookEngine());
        const hotDisposers: Array<() => void> = [];
        const required: string[] = [];
        const setup = vi.fn();
        const mintHostActivation = vi.fn();
        const schema = Promise.withResolvers<Response>();
        const fetchSchema = vi.fn(() => schema.promise);
        let adapter!: { reconcile(manifest: unknown, current: () => boolean): Promise<void>; stop(): Promise<void> };
        const definition = {
            manifest: { ...descriptor, settings: { schema: 'settings.json' }, features: { required: ['or3-openrouter-media'] } },
            setup,
        };
        vi.stubGlobal('fetch', fetchSchema);
        try {
            await loadHostPlugin(hooks, hotDisposers, {
                '~/composables/auth/useSessionContext': { useSessionContext: () => ({ data: Vue.ref({ secretStoreEnabled: true }) }) },
                '~/composables/plugins/portable-client-runtime': { mintHostActivation },
                '~/utils/or-media/trusted': { trustedToolRegistrar: () => {} },
                '~/composables/plugins/workspace-plugin-coordinator': { getWorkspacePluginCoordinator: () => ({
                    register: (value: typeof adapter) => { adapter = value; return async () => {}; },
                }) },
                '~~/shared/plugins/host-esm-facade-runtime': { TRUSTED_HOST_FEATURES: [], createProductionModuleV2Loader: () => ({
                    resolve: () => ({ status: 'ready', load: async () => ({ status: 'loaded', module: { default: definition } }) }),
                }) },
            }, required);
            let current = true;
            const activating = adapter.reconcile(manifest(true), () => current);
            await vi.waitFor(() => expect(fetchSchema).toHaveBeenCalledOnce());
            expect(required).toEqual(expect.arrayContaining([
                '~/composables/plugins/trusted-runtime-services', '~/composables/plugins/trusted-host-context',
                '~/utils/or-media/trusted', '~/composables/plugins/portable-client-runtime',
            ]));
            expect(mintHostActivation).not.toHaveBeenCalled();
            current = false;
            schema.resolve(Response.json({ properties: {} }));
            await activating;
            expect(mintHostActivation).not.toHaveBeenCalled();
            expect(setup).not.toHaveBeenCalled();
            await adapter.stop();
        } finally {
            schema.resolve(Response.json({}));
            vi.unstubAllGlobals();
            for (const dispose of hotDisposers) dispose();
        }
    });

    it('registers synchronously and loads the runtime only when a trusted package activates', async () => {
        const hooks = createTypedHookEngine(createHookEngine());
        const hotDisposers: Array<() => void> = [];
        const required: string[] = [];
        const adapters: Array<{ reconcile(manifest: unknown): Promise<void>; stop(): Promise<void> }> = [];
        const ensureHostEsmAbi = vi.fn(async () => undefined);
        const blocked = { status: 'blocked', code: 'fixture-blocked', message: 'blocked by the fixture' };
        const onError = vi.spyOn(console, 'error').mockImplementation(() => {});
        try {
            const setup = loadHostPlugin(hooks, hotDisposers, {
                '~/utils/remote-access': { isRemoteAccess: () => false },
        '~/utils/remote-plugin-api': { pluginFetch: (...args: Parameters<typeof fetch>) => fetch(...args) },
        '~/plugins/00-host-esm-facade.client': { ensureHostEsmAbi },
                '~~/shared/plugins/host-esm-facade-runtime': { TRUSTED_HOST_FEATURES: [], createProductionModuleV2Loader: () => ({ resolve: () => blocked }) },
                '~/composables/plugins/workspace-plugin-coordinator': { getWorkspacePluginCoordinator: () => ({
                    register: (adapter: typeof adapters[number]) => { adapters.push(adapter); return async () => {}; },
                }) },
            }, required);
            expect(setup).toBeUndefined();
            expect(adapters).toHaveLength(1);
            await adapters[0]!.reconcile(manifest(false));
            expect(required.filter(name => runtimeModules.includes(name))).toEqual([]);
            expect(ensureHostEsmAbi).not.toHaveBeenCalled();

            await adapters[0]!.reconcile(manifest(true));
            expect(runtimeModules.every(name => required.includes(name))).toBe(true);
            expect(ensureHostEsmAbi).toHaveBeenCalledOnce();
            expect(onError).toHaveBeenCalledWith(
                `[trusted-v2-clients] activation failed for ${descriptor.id}`,
                expect.objectContaining({ message: 'fixture-blocked: blocked by the fixture' }),
            );
            await adapters[0]!.stop();
        } finally {
            onError.mockRestore();
            for (const dispose of hotDisposers) dispose();
        }
    });
});

// Run against two extracted, independently built archives. No plugin checkout
// is required to run the host suite without this qualification fixture.
const root = process.env.OR3_MEDIA_PACKAGE_FIXTURES;
it.runIf(root)('activates reviewed media packages independently and releases the last shared tools', async () => {
    const { ModuleV2Loader } = await import('~~/shared/plugins/module-v2-loader');
    const { TRUSTED_HOST_FEATURES } = await import('~~/shared/plugins/host-esm-facade-runtime');
    const { useToolRegistry } = await import('~/utils/chat/tools-public');
    const { resolveToolCard } = await import('~/composables/chat/tool-cards');
    const { verifyPluginV2Compatibility } = await import('~~/shared/plugins/v2-compatibility');
    const { OR3_PLUGIN_V2_HOST_CAPABILITIES: host } = await import('~~/server/admin/plugins/v2-host-capabilities');
    const { Or3ExtensionManifestV2Schema } = await import('~~/server/admin/extensions/types');
    const hooks = createTypedHookEngine(createHookEngine());
    const entries = new Map<string, string>();
    const tools = useToolRegistry();
    let manager!: TrustedV2ClientManager;
    const hotDisposers: Array<() => void> = [];
    await loadHostPlugin(hooks, hotDisposers, {
        '~/composables/plugins/trusted-v2-manager': { TrustedV2ClientManager,
            installTrustedV2ClientManager: (value: TrustedV2ClientManager) => { manager = value; } },
        '~/utils/or-media/trusted': await import('~/utils/or-media/trusted'),
        '~~/shared/plugins/host-esm-facade-runtime': { TRUSTED_HOST_FEATURES, createProductionModuleV2Loader: () =>
            new ModuleV2Loader({
                assetUrl: ({ pluginId }) => '/' + pluginId,
                hostExternals: { vue: Vue, '@or3/plugin-sdk': {} },
                trustedHostUiEvidence: { generatedFacade: true, importMap: true, vueSingletonIdentity: true,
                    sdkSingletonIdentity: true, vueReactivity: true, vueComponentRendering: true, cspCompatible: true },
                importModule: url => import(/* @vite-ignore */ entries.get(url)!),
            }) },
    });
    function descriptor(slug: string): import('~~/shared/plugins/runtime-descriptor').PackageV2PluginDescriptor {
        const directory = resolve(root!, slug);
        const bytes = readFileSync(resolve(directory, 'client.mjs'));
        const manifest = Or3ExtensionManifestV2Schema.parse(JSON.parse(readFileSync(resolve(directory, 'or3.manifest.json'), 'utf8')));
        expect(verifyPluginV2Compatibility({ manifest, host, dependencies: [] }).status).not.toBe('blocked');
        entries.set('/' + manifest.id, 'data:text/javascript;base64,' + bytes.toString('base64'));
        return {
            id: manifest.id, name: manifest.name, version: manifest.version, workspaceId: 'one',
            manifestVersion: 2, source: 'package', trust: 'trusted-host', effectiveGrants: manifest.requestedGrants,
            policyRevision: 'p', grantsRevision: 'g', resolvedDependencyKeys: [], pluginApiVersion: '2.1.0',
            descriptorKey: ('sha256-' + slug) as `sha256-${string}`,
            artifact: { kind: 'package-v2', packageDigest: 'sha256-package', clientEntry: 'client.mjs',
                client: { entry: 'client.mjs', isolation: 'host', digest: 'sha256-client' }, serverRoutes: [] },
        };
    }
    const registered = (kind: string) => {
        const directory = resolve(root!, kind);
        const schema = JSON.parse(readFileSync(resolve(directory, 'tool.json'), 'utf8'));
        return { descriptor: descriptor(kind), name: schema.name as string };
    };
    const { descriptor: image, name: imageName } = registered('image');
    const { descriptor: video, name: videoName } = registered('video');
    const load = (...items: typeof image[]) => manager.reconcile({
        workspaceId: 'one', revision: String(items.length),
        installedPluginIds: [image.id, video.id], enabledPluginIds: items.map(item => item.id),
        runtime: Object.fromEntries(items.map(item => [item.id, { descriptorStatus: 'ready',
            descriptor: item, lifecycleCoverage: 'managed-v2', hasServerRoutes: false, loadAllowed: true }])),
    }, 'one');
    try {
        await load(image);
        expect(tools.getTool(imageName)?.requiresChatOptIn).toBe(true);
        expect(tools.getTool(videoName)).toBeFalsy();
        await load(image, video);
        expect(resolveToolCard(imageName)).toBeTruthy();
        expect(resolveToolCard(videoName)).toBeTruthy();
        await load(video);
        expect(tools.getTool(imageName)).toBeFalsy();
        expect(tools.getTool(videoName)?.timeoutMs).toBe(900000);
        expect(tools.getTool('search_media_models')).toBeTruthy();
        await load();
        expect(tools.getTool(videoName)).toBeFalsy();
        expect(tools.getTool('search_media_models')).toBeFalsy();
        expect(resolveToolCard(videoName)).toBeNull();
    } finally {
        await manager.stopAll();
        hotDisposers[0]!();
    }
});
