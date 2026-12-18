import { afterEach, expect, it, vi } from 'vitest';
import { createDescriptorKey } from '~~/shared/plugins/descriptor-key';
import { sha256Identity } from '~~/shared/plugins/digest';
import { WorkspacePluginCoordinator } from '~~/shared/plugins/workspace-plugin-coordinator';
import { TrustedV2ClientManager } from '~/composables/plugins/trusted-v2-manager';
import {
    deactivatePortableClient, ensurePortableClientActivation, removePortableClientSource, setPortableClientSource,
} from '~/composables/plugins/portable-client-runtime';

vi.mock('~/composables/auth/useSessionContext', () => ({ getCachedSessionContext: () => null }));

const pluginId = 'fixture.home';
const source = 'export const fixture = true;';
afterEach(async () => {
    removePortableClientSource(pluginId);
    await deactivatePortableClient(pluginId);
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
});

it('lets independent Home providers start together while respecting trusted dependencies', async () => {
    let release!: () => void;
    const slow = new Promise<void>(resolve => { release = resolve; });
    const started: string[] = [];
    const manager = new TrustedV2ClientManager({
        async activate(item) {
            started.push(item.id);
            if (item.id === 'one') await slow;
            return { dispose: async () => {} };
        },
    });
    const ids = ['one', 'two', 'dependent'];
    const runtime = Object.fromEntries(ids.map(id => [id, {
        descriptorStatus: 'ready', loadAllowed: true,
        descriptor: {
            id, descriptorKey: 'sha256-' + id, workspaceId: 'ws', manifestVersion: 2, effectiveGrants: [],
            trust: 'trusted-host', source: 'package', resolvedDependencyKeys: id === 'dependent' ? ['sha256-one'] : [],
            artifact: { kind: 'package-v2', clientEntry: 'client.mjs', client: { isolation: 'host' } },
        },
    }]));
    const onError = vi.fn();
    const coordinator = new WorkspacePluginCoordinator({
        fetchManifest: async () => ({ workspaceId: 'ws', revision: '1', installedPluginIds: ids, enabledPluginIds: ids, runtime }),
        onError,
    });
    coordinator.register({ name: 'trusted', stop: () => manager.stopAll(), reconcile: manifest => manager.reconcile(manifest, 'ws') });
    coordinator.register({ name: 'portable', stop: async () => {}, reconcile: async () => { started.push('portable'); } });
    const refresh = coordinator.refresh({ workspaceId: 'ws', sessionKey: 'alice' });
    try {
        await vi.waitFor(() => expect([...started].sort()).toEqual(['one', 'portable', 'two']));
        expect(manager.readyWorkspaceId.value).toBeNull();
        release();
        await refresh;
        expect(started.at(-1)).toBe('dependent');
        expect(manager.readyWorkspaceId.value).toBe('ws');
        expect(onError).not.toHaveBeenCalled();
    } finally {
        release();
        await coordinator.dispose();
    }
});

it.each(['digest', 'grants', 'workspace', 'authorized'])('keeps the portable relay inert until both checks pass (%s)', async mode => {
    const packageDigest = await sha256Identity('fixture');
    const identity = {
        id: pluginId, name: 'Fixture', version: '1.0.0', pluginApiVersion: '2.0.0',
        workspaceId: 'ws', policyRevision: '1', grantsRevision: '1', resolvedDependencyKeys: [],
        manifestVersion: 2, trust: 'isolated-client', source: 'package', effectiveGrants: ['ui.pane.register'],
        artifact: { kind: 'package-v2', packageDigest, clientEntry: 'client.mjs', serverRoutes: [],
            client: { entry: 'client.mjs', isolation: 'worker', digest: await sha256Identity(source) } },
    } as const;
    const descriptor = { ...identity, descriptorKey: await createDescriptorKey(identity) };
    setPortableClientSource({
        descriptor, workspaceId: 'ws',
        runtimeEntry: { descriptor, descriptorStatus: 'ready', loadAllowed: true, hasServerRoutes: false, lifecycleCoverage: 'managed-v2' },
    });
    vi.spyOn(navigator, 'userAgent', 'get').mockReturnValue('Chrome/140');
    let mint!: (response: Response) => void;
    let serve!: (response: Response) => void;
    const fetch = vi.fn((url: string, options: RequestInit) => {
        if (options.method === 'DELETE') return Promise.resolve(Response.json({ ok: true }));
        if (url === '/api/plugins/isolation/activation') return new Promise<Response>(resolve => { mint = resolve; });
        return new Promise<Response>(resolve => { serve = resolve; });
    });
    vi.stubGlobal('fetch', fetch);
    const pending = ensurePortableClientActivation(pluginId);
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(2));
    const frame = document.querySelector<HTMLIFrameElement>('iframe[name="or3-portable-fixture.home"]')!;
    expect(frame.getAttribute('sandbox')).toBe('allow-scripts');
    const relay = frame.contentWindow!;
    const sent = vi.spyOn(relay, 'postMessage').mockImplementation(() => {});
    const reply = (or3Portable: string) => window.dispatchEvent(new MessageEvent('message', {
        source: relay, origin: 'null', data: { or3Portable },
    }));
    reply('frame-ready');
    const started = () => sent.mock.calls.filter(([message]) => message.or3Portable === 'start');
    const handle = Response.json({ activation: {
        activationId: 'handle', generation: 1, packageDigest, approvedGrants: mode === 'grants' ? [] : identity.effectiveGrants,
    } });
    if (mode === 'workspace') {
        await deactivatePortableClient(pluginId);
        expect(frame.isConnected).toBe(false);
    }
    if (mode === 'digest') mint(handle);
    else serve(new Response(source));
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(started()).toHaveLength(0);
    if (mode === 'digest') serve(new Response('different'));
    else mint(handle);
    if (mode === 'authorized') {
        await vi.waitFor(() => expect(started()).toHaveLength(1));
        expect(started()[0]![0]).toMatchObject({ moduleSource: source });
        // Stop at the boundary. No publisher code runs in this test.
        reply('worker-error');
    }
    const result = await pending;
    if (mode === 'digest') expect(result?.blockCode).toBe('served-bytes-mismatch');
    if (mode === 'grants') expect(result?.blockCode).toBe('activation-identity-mismatch');
    if (mode !== 'authorized') expect(started()).toHaveLength(0);
    expect(frame.isConnected).toBe(false);
});
