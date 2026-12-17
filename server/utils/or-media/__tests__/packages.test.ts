import { beforeEach, expect, it, vi } from 'vitest';
import type { H3Event } from 'h3';
import { mediaFeatures, mediaGrants } from '~~/shared/or-media/contribution';
import { authorizeMediaPackages } from '../packages';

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
});
it('does not admit an uninstalled sibling or ambiguous operation', async () => {
    await expect(authorizeMediaPackages(event, 'space', ['image', 'video'])).rejects.toMatchObject({ statusCode: 403 });
    state.results.push(entry());
    await expect(authorizeMediaPackages(event, 'space', ['image'])).rejects.toMatchObject({ statusCode: 403 });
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
