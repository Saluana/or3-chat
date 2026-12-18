import { beforeEach, expect, it, vi } from 'vitest';
import type { H3Event } from 'h3';
import { mediaFeatures, mediaGrants } from '~~/shared/or-media/contribution';
import { mkdtemp, readFile, writeFile, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { images } from '~~/shared/or-media/__tests__/fixtures';
import { selectedMedia, authorizeMediaPackages } from '../packages';

const state = vi.hoisted(() => ({ enabled: ['publisher.art'], allowed: true, results: [] as unknown[] }));
vi.mock('../../../admin/stores/registry', () => ({ getWorkspaceSettingsStore: () => ({}) }));
vi.mock('../../../admin/plugins/workspace-plugin-store', () => ({ getEnabledPlugins: () => state.enabled }));
vi.mock('../../../admin/plugins/package-route-catalog', () => ({
    PluginPackageRouteCatalog: class { listSelected() { return []; } },
}));
vi.mock('../../../admin/plugins/package-runtime-eligibility', () => ({
    shopRuntimeDecision: () => ({ allowed: state.allowed }),
    evaluateSelectedPackageRuntimeEligibility: () => state.results,
}));
const event = {} as H3Event;
const entry = () => ({
    catalog: { pluginId: 'publisher.art', packageDigest: 'sha256-one', manifest: {
        trust: 'trusted-host', runtime: { client: { isolation: 'host' } },
        features: { required: [mediaFeatures.image] },
    } },
    status: 'ready',
    grants: { status: 'current', requestedGrants: [...mediaGrants], approvedGrants: [...mediaGrants] },
});
beforeEach(() => Object.assign(state, { enabled: ['publisher.art'], allowed: true, results: [entry()] }));

it('binds the reviewed operation to its immutable package and refuses a replacement mid-job', async () => {
    const binding = await authorizeMediaPackages(event, 'space', ['image']);
    expect(binding).toEqual({ image: 'publisher.art@sha256-one' });
    const updated = entry();
    updated.catalog.packageDigest = 'sha256-two';
    state.results = [updated];
    await expect(authorizeMediaPackages(event, 'space', ['image'], binding)).rejects.toMatchObject({ statusCode: 403 });
    const poll = () => authorizeMediaPackages(event, 'space', ['image'], binding, { pinDigest: false });
    await expect(poll()).resolves.toEqual({ image: 'publisher.art@sha256-two' });
    updated.catalog.pluginId = 'publisher.other';
    await expect(poll()).rejects.toMatchObject({ statusCode: 403 });
});
it('does not admit an uninstalled sibling or ambiguous operation', async () => {
    await expect(authorizeMediaPackages(event, 'space', ['image', 'video'])).rejects.toMatchObject({ statusCode: 403 });
    state.results.push(entry());
    await expect(authorizeMediaPackages(event, 'space', ['image'])).rejects.toMatchObject({
        statusCode: 403, statusMessage: 'Multiple conflicting media plugins are enabled for this workspace.',
    });
});
it('refuses disabled, isolated, blocked and unapproved packages', async () => {
    const check = () => expect(authorizeMediaPackages(event, 'space', ['image'])).rejects.toMatchObject({ statusCode: 403 });
    const item = entry();
    state.results = [item];
    state.allowed = false;
    await check();
    state.allowed = true;
    item.catalog.manifest.trust = 'isolated-client';
    await check();
    item.catalog.manifest.trust = 'trusted-host';
    item.status = 'blocked';
    await check();
    item.status = 'ready';
    item.grants.approvedGrants.pop();
    await check();
    state.enabled = [];
    state.results = [entry()];
    await check();
});

it('loads reviewed data only from regular, bounded package files', async () => {
    const packagePath = await mkdtemp(join(tmpdir(), 'provider-test-'));
    try {
        const item = entry();
        Object.assign(item.catalog, { packagePath });
        state.results = [item];
        const read = () => selectedMedia(event, 'space', 'image');
        const deny = () => expect(read()).rejects.toMatchObject({ statusCode: 403 });
        const { label, icon, defaultModel, actions } = images;
        await writeFile(join(packagePath, 'provider-tool.json'), JSON.stringify({
            operation: 'openrouter.image', label, icon, defaultModel, actions,
        }));
        await deny();
        const path = join(packagePath, 'tool.json');
        await writeFile(path, JSON.stringify(images.tool));
        await expect(read()).resolves.toMatchObject([{ tool: images.tool, identity: 'publisher.art@sha256-one' }]);
        await writeFile(path, ' '.repeat(16_385) + JSON.stringify(images.tool));
        await deny();
        await rm(path);
        await writeFile(join(packagePath, 'alias'), JSON.stringify(images.tool));
        await symlink('alias', path);
        await deny();
    } finally { await rm(packagePath, { recursive: true }); }
});

const root = process.env.OR3_MEDIA_PACKAGE_FIXTURES;
it.runIf(root).each(['image', 'video'] as const)('admits the rebuilt %s archive', async kind => {
    const item = entry();
    Object.assign(item.catalog, { packagePath: join(root!, kind) });
    const manifest = JSON.parse(await readFile(join(root!, kind, 'or3.manifest.json'), 'utf8'));
    Object.assign(item.catalog.manifest, { name: manifest.name, features: manifest.features });
    state.results = [item];
    await expect(selectedMedia(event, 'space', kind)).resolves.toMatchObject([{ kind }]);
});
